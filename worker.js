export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname;
    const method = request.method;

    const json = (data, status = 200) =>
      Response.json(data, { status });

    async function ensureSchema() {
      await env.DB.prepare(`
        CREATE TABLE IF NOT EXISTS products (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          name TEXT NOT NULL,
          description TEXT DEFAULT '',
          price REAL NOT NULL DEFAULT 0,
          image_url TEXT DEFAULT '',
          category TEXT DEFAULT '',
          stock INTEGER NOT NULL DEFAULT 0,
          active INTEGER NOT NULL DEFAULT 1,
          created_at TEXT DEFAULT CURRENT_TIMESTAMP
        )
      `).run();

      await env.DB.prepare(`
        CREATE TABLE IF NOT EXISTS orders (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          customer_name TEXT NOT NULL,
          phone TEXT NOT NULL,
          address TEXT DEFAULT '',
          items_json TEXT NOT NULL,
          total REAL NOT NULL DEFAULT 0,
          status TEXT DEFAULT 'new',
          created_at TEXT DEFAULT CURRENT_TIMESTAMP
        )
      `).run();

      await env.DB.prepare(`
        CREATE TABLE IF NOT EXISTS admin_credentials (
          id INTEGER PRIMARY KEY CHECK (id = 1),
          salt TEXT NOT NULL,
          password_hash TEXT NOT NULL,
          iterations INTEGER NOT NULL DEFAULT 210000,
          updated_at TEXT DEFAULT CURRENT_TIMESTAMP
        )
      `).run();

      // إضافة عمود لتسجيل واش سبق خصم المخزون من الطلبية
      const orderColumns = await env.DB.prepare(
        "PRAGMA table_info(orders)"
      ).all();

      if (!orderColumns.results.some(column => column.name === "stock_deducted")) {
        await env.DB.prepare(`
          ALTER TABLE orders
          ADD COLUMN stock_deducted INTEGER NOT NULL DEFAULT 0
        `).run();
      }

      // الطلبيات القديمة التي حالتها تم التسليم لا نخصم مخزونها مرة أخرى
      await env.DB.prepare(`
        UPDATE orders
        SET stock_deducted = 1
        WHERE status = 'delivered' AND stock_deducted = 0
      `).run();

      // خصم المخزون عند تحويل الطلبية إلى تم التسليم
      await env.DB.prepare(`
        CREATE TRIGGER IF NOT EXISTS deduct_stock_when_order_delivered
        AFTER UPDATE OF status ON orders
        WHEN NEW.status = 'delivered'
          AND OLD.status != 'delivered'
          AND NEW.stock_deducted = 0
        BEGIN
          SELECT CASE
            WHEN EXISTS (
              SELECT 1
              FROM json_each(NEW.items_json) AS item
              LEFT JOIN products AS product
                ON product.id = CAST(json_extract(item.value, '$.id') AS INTEGER)
              WHERE product.id IS NULL
                OR product.stock < CAST(json_extract(item.value, '$.quantity') AS INTEGER)
            )
            THEN RAISE(ABORT, 'INSUFFICIENT_STOCK')
          END;

          UPDATE products
          SET stock = stock - (
            SELECT CAST(json_extract(item.value, '$.quantity') AS INTEGER)
            FROM json_each(NEW.items_json) AS item
            WHERE CAST(json_extract(item.value, '$.id') AS INTEGER) = products.id
          )
          WHERE id IN (
            SELECT CAST(json_extract(item.value, '$.id') AS INTEGER)
            FROM json_each(NEW.items_json) AS item
          );

          UPDATE orders
          SET stock_deducted = 1
          WHERE id = NEW.id;
        END;
      `).run();
    }

    function toBase64(bytes) {
      let binary = "";
      for (const byte of bytes) binary += String.fromCharCode(byte);
      return btoa(binary);
    }

    function fromBase64(value) {
      const binary = atob(value);
      return Uint8Array.from(binary, char => char.charCodeAt(0));
    }

    async function hashPassword(password, saltBase64, iterations = 210000) {
      const salt = saltBase64
        ? fromBase64(saltBase64)
        : crypto.getRandomValues(new Uint8Array(16));

      const key = await crypto.subtle.importKey(
        "raw",
        new TextEncoder().encode(password),
        "PBKDF2",
        false,
        ["deriveBits"]
      );

      const bits = await crypto.subtle.deriveBits(
        {
          name: "PBKDF2",
          salt,
          iterations,
          hash: "SHA-256"
        },
        key,
        256
      );

      return {
        salt: toBase64(salt),
        hash: toBase64(new Uint8Array(bits)),
        iterations
      };
    }

    function constantTimeEqual(a, b) {
      if (typeof a !== "string" || typeof b !== "string") return false;
      if (a.length !== b.length) return false;

      let result = 0;
      for (let i = 0; i < a.length; i++) {
        result |= a.charCodeAt(i) ^ b.charCodeAt(i);
      }
      return result === 0;
    }

    async function verifyPassword(password) {
      if (typeof password !== "string" || !password) return false;

      const saved = await env.DB.prepare(`
        SELECT salt, password_hash, iterations
        FROM admin_credentials
        WHERE id = 1
      `).first();

      if (!saved) {
        return !!env.ADMIN_PASSWORD &&
          constantTimeEqual(password, env.ADMIN_PASSWORD);
      }

      const result = await hashPassword(
        password,
        saved.salt,
        saved.iterations
      );

      return constantTimeEqual(result.hash, saved.password_hash);
    }

    async function savePassword(password) {
      const result = await hashPassword(password);

      await env.DB.prepare(`
        INSERT INTO admin_credentials
          (id, salt, password_hash, iterations, updated_at)
        VALUES (1, ?, ?, ?, CURRENT_TIMESTAMP)
        ON CONFLICT(id) DO UPDATE SET
          salt = excluded.salt,
          password_hash = excluded.password_hash,
          iterations = excluded.iterations,
          updated_at = CURRENT_TIMESTAMP
      `).bind(
        result.salt,
        result.hash,
        result.iterations
      ).run();
    }

    function getToken() {
      const header = request.headers.get("Authorization") || "";
      return header.startsWith("Bearer ") ? header.slice(7) : "";
    }

    async function isAdmin() {
      return await verifyPassword(getToken());
    }

    function validNewPassword(password) {
      return typeof password === "string" &&
        password.length >= 8 &&
        password.length <= 128;
    }

    try {
      if (path === "/api/health") {
        return json({
          success: true,
          store: "TANGERSTYLO",
          message: "Store is running"
        });
      }

      if (path.startsWith("/api/")) {
        if (!env.DB) {
          return json({
            success: false,
            message: "Database binding DB not found"
          }, 500);
        }

        await ensureSchema();

        // فحص قاعدة البيانات
        if (path === "/api/db-check" && method === "GET") {
          const result = await env.DB
            .prepare("SELECT 1 AS ok")
            .first();

          return json({
            success: true,
            database: "Connected",
            result
          });
        }

        // استرجاع كلمة السر باستعمال مفتاح الاسترجاع السري
        if (path === "/api/admin/recover-password" && method === "POST") {
          const recoveryKey = request.headers.get("X-Recovery-Key") || "";

          if (
            !env.ADMIN_RECOVERY_KEY ||
            !constantTimeEqual(recoveryKey, env.ADMIN_RECOVERY_KEY)
          ) {
            return json({
              success: false,
              message: "مفتاح الاسترجاع غير صحيح"
            }, 401);
          }

          const data = await request.json();
          const newPassword = data.new_password;

          if (!validNewPassword(newPassword)) {
            return json({
              success: false,
              message: "كلمة السر الجديدة يجب أن تكون بين 8 و128 حرفاً"
            }, 400);
          }

          await savePassword(newPassword);

          return json({
            success: true,
            message: "تم تغيير كلمة السر بنجاح. يمكنك الدخول بها الآن."
          });
        }

        // عرض المنتجات للزبائن
        if (path === "/api/products" && method === "GET") {
          const result = await env.DB.prepare(`
            SELECT * FROM products
            WHERE active = 1
            ORDER BY id DESC
          `).all();

          return json({
            success: true,
            products: result.results
          });
        }

        // تسجيل طلب جديد
        if (path === "/api/orders" && method === "POST") {
          const data = await request.json();

          const customerName =
            String(data.customer_name || "").trim();
          const phone = String(data.phone || "").trim();
          const address = String(data.address || "").trim();
          const requestedItems = data.items;

          if (
            !customerName || customerName.length > 100 ||
            !phone || phone.length > 30 ||
            !address || address.length > 300 ||
            !Array.isArray(requestedItems) ||
            requestedItems.length === 0 ||
            requestedItems.length > 50
          ) {
            return json({
              success: false,
              message: "معلومات الزبون أو المنتجات غير صحيحة"
            }, 400);
          }

          const quantities = new Map();

          for (const item of requestedItems) {
            const id = Number(item.id);
            const quantity = Number(item.quantity);

            if (
              !Number.isInteger(id) || id <= 0 ||
              !Number.isInteger(quantity) || quantity <= 0
            ) {
              return json({
                success: false,
                message: "كمية أو رقم منتج غير صحيح"
              }, 400);
            }

            quantities.set(
              id,
              (quantities.get(id) || 0) + quantity
            );
          }

          const items = [];
          let total = 0;

          for (const [id, quantity] of quantities) {
            const product = await env.DB.prepare(`
              SELECT id, name, price, stock
              FROM products
              WHERE id = ? AND active = 1
            `).bind(id).first();

            if (!product) {
              return json({
                success: false,
                message: "أحد المنتجات لم يعد متوفراً"
              }, 400);
            }

            if (quantity > product.stock) {
              return json({
                success: false,
                message: "الكمية المطلوبة غير متوفرة للمنتج: " +
                  product.name
              }, 400);
            }

            const subtotal = Number(product.price) * quantity;
            total += subtotal;

            items.push({
              id: product.id,
              name: product.name,
              price: Number(product.price),
              quantity,
              subtotal
            });
          }

          const result = await env.DB.prepare(`
            INSERT INTO orders
            (customer_name, phone, address, items_json, total, status)
            VALUES (?, ?, ?, ?, ?, 'new')
          `).bind(
            customerName,
            phone,
            address,
            JSON.stringify(items),
            total
          ).run();

          return json({
            success: true,
            message: "تم تسجيل الطلب بنجاح",
            order_id: result.meta.last_row_id,
            total,
            items
          }, 201);
        }

        // حماية جميع مسارات الإدارة باستثناء الاسترجاع
        if (path.startsWith("/api/admin/")) {
          if (!(await isAdmin())) {
            return json({
              success: false,
              message: "Unauthorized"
            }, 401);
          }
        }

        // تغيير كلمة السر من داخل لوحة الإدارة
        if (path === "/api/admin/change-password" && method === "POST") {
          const data = await request.json();
          const currentPassword = String(data.current_password || "");
          const newPassword = data.new_password;

          if (!await verifyPassword(currentPassword) ||
              !constantTimeEqual(currentPassword, getToken())) {
            return json({
              success: false,
              message: "كلمة السر الحالية غير صحيحة"
            }, 401);
          }

          if (!validNewPassword(newPassword)) {
            return json({
              success: false,
              message: "كلمة السر الجديدة يجب أن تكون بين 8 و128 حرفاً"
            }, 400);
          }

          if (constantTimeEqual(currentPassword, newPassword)) {
            return json({
              success: false,
              message: "اختار كلمة سر مختلفة عن الحالية"
            }, 400);
          }

          await savePassword(newPassword);

          return json({
            success: true,
            message: "تم تغيير كلمة السر بنجاح"
          });
        }

        // رفع الصور إلى ImageKit
        if (path === "/api/admin/upload" && method === "POST") {
          if (!env.IMAGEKIT_PRIVATE_KEY) {
            return json({
              success: false,
              message: "ImageKit private key is missing"
            }, 500);
          }

          const formData = await request.formData();
          const file = formData.get("file");

          if (!file || typeof file.arrayBuffer !== "function") {
            return json({
              success: false,
              message: "المرجو اختيار صورة"
            }, 400);
          }

          if (!file.type || !file.type.startsWith("image/")) {
            return json({
              success: false,
              message: "الملف المختار ليس صورة"
            }, 400);
          }

          if (file.size > 10 * 1024 * 1024) {
            return json({
              success: false,
              message: "حجم الصورة يجب ألا يتجاوز 10 ميغابايت"
            }, 400);
          }

          const uploadData = new FormData();
          uploadData.append("file", file);
          uploadData.append(
            "fileName",
            file.name || `tangerstylo-${Date.now()}.jpg`
          );
          uploadData.append("folder", "/tangerstylo-products");

          const uploadResponse = await fetch(
            "https://upload.imagekit.io/api/v1/files/upload",
            {
              method: "POST",
              headers: {
                Authorization:
                  `Basic ${btoa(env.IMAGEKIT_PRIVATE_KEY + ":")}`
              },
              body: uploadData
            }
          );

          const uploadResult = await uploadResponse.json();

          if (!uploadResponse.ok) {
            return json({
              success: false,
              message: uploadResult.message ||
                "فشل رفع الصورة إلى ImageKit"
            }, 502);
          }

          return json({
            success: true,
            message: "تم رفع الصورة بنجاح",
            image_url: uploadResult.url,
            file_id: uploadResult.fileId
          });
        }

        // عرض المنتجات للإدارة
        if (path === "/api/admin/products" && method === "GET") {
          const result = await env.DB.prepare(`
            SELECT * FROM products ORDER BY id DESC
          `).all();

          return json({
            success: true,
            products: result.results
          });
        }

        // إضافة منتج
        if (path === "/api/admin/products" && method === "POST") {
          const data = await request.json();

          const name = String(data.name || "").trim();
          const price = Number(data.price);
          const stock = Number(data.stock || 0);

          if (
            !name ||
            !Number.isFinite(price) || price < 0 ||
            !Number.isInteger(stock) || stock < 0
          ) {
            return json({
              success: false,
              message: "Invalid product information"
            }, 400);
          }

          const result = await env.DB.prepare(`
            INSERT INTO products
            (name, description, price, image_url, category, stock, active)
            VALUES (?, ?, ?, ?, ?, ?, ?)
          `).bind(
            name,
            String(data.description || ""),
            price,
            String(data.image_url || ""),
            String(data.category || ""),
            stock,
            data.active === false ? 0 : 1
          ).run();

          return json({
            success: true,
            message: "Product added",
            id: result.meta.last_row_id
          });
        }

        // تعديل أو حذف منتج
        const productMatch = path.match(
          /^\/api\/admin\/products\/(\d+)$/
        );

        if (productMatch) {
          const id = Number(productMatch[1]);

          if (method === "PUT") {
            const data = await request.json();

            const name = String(data.name || "").trim();
            const price = Number(data.price);
            const stock = Number(data.stock || 0);

            if (
              !name ||
              !Number.isFinite(price) || price < 0 ||
              !Number.isInteger(stock) || stock < 0
            ) {
              return json({
                success: false,
                message: "Invalid product information"
              }, 400);
            }

            const result = await env.DB.prepare(`
              UPDATE products SET
                name = ?, description = ?, price = ?,
                image_url = ?, category = ?, stock = ?, active = ?
              WHERE id = ?
            `).bind(
              name,
              String(data.description || ""),
              price,
              String(data.image_url || ""),
              String(data.category || ""),
              stock,
              data.active === false ? 0 : 1,
              id
            ).run();

            return json({
              success: true,
              updated: result.meta.changes > 0
            });
          }

          if (method === "DELETE") {
            const result = await env.DB.prepare(
              "DELETE FROM products WHERE id = ?"
            ).bind(id).run();

            return json({
              success: true,
              deleted: result.meta.changes > 0
            });
          }
        }

        // عرض الطلبات للإدارة
        if (path === "/api/admin/orders" && method === "GET") {
          const result = await env.DB.prepare(`
            SELECT * FROM orders ORDER BY id DESC
          `).all();

          return json({
            success: true,
            orders: result.results
          });
        }

        // تغيير حالة الطلب
        const statusMatch = path.match(
          /^\/api\/admin\/orders\/(\d+)\/status$/
        );

        if (statusMatch && method === "PATCH") {
          const orderId = Number(statusMatch[1]);
          const data = await request.json();
          const status = String(data.status || "");

          const allowedStatuses = [
            "new",
            "preparing",
            "ready",
            "delivered",
            "cancelled"
          ];

          if (!allowedStatuses.includes(status)) {
            return json({
              success: false,
              message: "حالة الطلب غير صحيحة"
            }, 400);
          }

          let result;
          try {
            result = await env.DB.prepare(`
              UPDATE orders
              SET status = ?
              WHERE id = ?
            `).bind(status, orderId).run();
          } catch (error) {
            if (String(error.message || error).includes("INSUFFICIENT_STOCK")) {
              return json({
                success: false,
                message: "لا يمكن تأكيد التسليم: المخزون غير كافٍ لأحد المنتجات. راجع الكميات أولاً."
              }, 409);
            }
            throw error;
          }

          if (result.meta.changes === 0) {
            return json({
              success: false,
              message: "الطلب غير موجود"
            }, 404);
          }

          return json({
            success: true,
            message: "تم تحديث حالة الطلب بنجاح",
            order_id: orderId,
            status
          });
        }

        return json({
          success: false,
          message: "API route not found"
        }, 404);
      }

      // ملفات المتجر
      if (env.ASSETS) {
        return env.ASSETS.fetch(request);
      }

      return new Response("TANGERSTYLO Store");

    } catch (error) {
      return json({
        success: false,
        message: error.message
      }, 500);
    }
  }
};
