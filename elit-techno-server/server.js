
const express = require('express');
const mongoose = require('mongoose');
const cors = require('cors');
require('dotenv').config();

const app = express();

app.use(cors());
app.use(express.json({ limit: '10mb' }));

const productSchema = new mongoose.Schema({}, {
    strict: false,
    timestamps: true
});

const Product = mongoose.model('Product', productSchema);

const orderSchema = new mongoose.Schema({
    orderId: { type: String, required: true, unique: true },
    userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
    date: { type: Date, default: Date.now },
    status: { type: String, default: 'Ожидает подтверждения' },
    customer: { type: Object, default: {} },
    phone: String,
    address: String,
    location: String,
    comment: String,
    items: { type: Array, default: [] },
    total: { type: Number, required: true },
    currency: { type: String, default: 'UZS' }
}, { timestamps: true });

const Order = mongoose.model('Order', orderSchema);

const userSchema = new mongoose.Schema({
    name: { type: String, required: true, trim: true },
    phone: { type: String, trim: true, default: '' },
    address: { type: String, trim: true, default: '' }
}, { timestamps: true });

const User = mongoose.model('User', userSchema);



app.get('/', (req, res) => {
    res.json({
        status: 'online',
        project: 'Elit-Techno'
    });
});


// Создать заказ с серверной проверкой товаров
app.post('/api/orders', async (req, res) => {
    try {
        const { orderId, userId, items, customer, phone, address, location, comment, currency } = req.body;

        if (!Array.isArray(items) || items.length === 0) {
            return res.status(400).json({ error: 'Корзина пуста' });
        }

        const checkedItems = [];
        let total = 0;

        for (const item of items) {
            const productId = Number(item.id);
            const qty = Number(item.qty);

            if (!Number.isInteger(productId) || !Number.isInteger(qty) || qty < 1) {
                return res.status(400).json({ error: 'Некорректный товар или количество' });
            }

            const product = await Product.findOne({ id: productId });

            if (!product) {
                return res.status(400).json({ error: 'Товар не найден: ' + productId });
            }

            const stock = Number(product.stock);
            if (!Number.isInteger(stock) || stock < 0 || qty > stock) {
                return res.status(409).json({ error: 'Недостаточно товара на складе: ' + product.name });
            }

            const price = Number(product.price);
            if (!Number.isFinite(price) || price < 0) {
                return res.status(400).json({ error: 'Некорректная цена товара' });
            }
            checkedItems.push({
                id: productId,
                name: product.name,
                brand: product.brand,
                qty,
                price
            });
            total += price * qty;
        }

        const order = await Order.create({
            orderId: 'ET-' + Date.now() + '-' + Math.floor(Math.random() * 10000),
            userId: userId || null,
            items: checkedItems,
            total,
            customer: customer || {},
            phone,
            address,
            location,
            comment,
            currency: currency || 'UZS'
        });

        res.status(201).json(order);
    } catch (err) {
        res.status(400).json({ error: err.message });
    }
});


// Подтверждение заказа: транзакционное списание остатков
app.post('/api/orders/:orderId/confirm', async (req, res) => {
    const adminKey = process.env.ADMIN_API_KEY;
    if (!adminKey || req.headers['x-admin-key'] !== adminKey) {
        return res.status(401).json({ error: 'Unauthorized' });
    }

    const session = await mongoose.startSession();
    let resultOrder;

    try {
        await session.withTransaction(async () => {
            const order = await Order.findOneAndUpdate(
                { orderId: req.params.orderId, status: 'Ожидает подтверждения' },
                { $set: { status: 'Обрабатывается' } },
                { new: true, session }
            );

            if (!order) {
                const err = new Error('Заказ не найден или уже обработан');
                err.statusCode = 409;
                throw err;
            }

            for (const item of order.items) {
                const qty = Number(item.qty);
                const updated = await Product.findOneAndUpdate(
                    { id: Number(item.id), stock: { $gte: qty } },
                    { $inc: { stock: -qty } },
                    { new: true, session }
                );

                if (!updated) {
                    const err = new Error('Недостаточно товара на складе: ' + item.name);
                    err.statusCode = 409;
                    throw err;
                }
            }

            order.status = 'Подтверждён';
            await order.save({ session });
            resultOrder = order;
        });

        res.json(resultOrder);
    } catch (err) {
        res.status(err.statusCode || 500).json({ error: err.message });
    } finally {
        await session.endSession();
    }
});

// Отклонение ожидающего заказа
app.post('/api/orders/:orderId/reject', async (req, res) => {
    const adminKey = process.env.ADMIN_API_KEY;
    if (!adminKey || req.headers['x-admin-key'] !== adminKey) {
        return res.status(401).json({ error: 'Unauthorized' });
    }

    try {
        const order = await Order.findOneAndUpdate(
            { orderId: req.params.orderId, status: 'Ожидает подтверждения' },
            { $set: { status: 'Отклонён' } },
            { new: true }
        );
        if (!order) {
            return res.status(409).json({ error: 'Заказ не найден или уже обработан' });
        }
        res.json(order);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// Отмена подтверждённого заказа: транзакционный возврат остатков
app.post('/api/orders/:orderId/cancel', async (req, res) => {
    const adminKey = process.env.ADMIN_API_KEY;
    if (!adminKey || req.headers['x-admin-key'] !== adminKey) {
        return res.status(401).json({ error: 'Unauthorized' });
    }

    const session = await mongoose.startSession();
    let resultOrder;

    try {
        await session.withTransaction(async () => {
            const order = await Order.findOneAndUpdate(
                { orderId: req.params.orderId, status: 'Подтверждён' },
                { $set: { status: 'Возврат обрабатывается' } },
                { new: true, session }
            );

            if (!order) {
                const err = new Error('Заказ не найден или уже отменён');
                err.statusCode = 409;
                throw err;
            }

            for (const item of order.items) {
                const result = await Product.updateOne(
                    { id: Number(item.id) },
                    { $inc: { stock: Number(item.qty) } },
                    { session }
                );

                if (!result.matchedCount) {
                    const err = new Error('Не найден товар для возврата: ' + item.name);
                    err.statusCode = 409;
                    throw err;
                }
            }

            order.status = 'Отменён';
            await order.save({ session });
            resultOrder = order;
        });

        res.json(resultOrder);
    } catch (err) {
        res.status(err.statusCode || 500).json({ error: err.message });
    } finally {
        await session.endSession();
    }
});

// Получить заказы (требуется административный ключ)
app.get('/api/orders', async (req, res) => {
    try {
        const adminKey = process.env.ADMIN_API_KEY;
        if (!adminKey || req.headers['x-admin-key'] !== adminKey) {
            return res.status(401).json({ error: 'Unauthorized' });
        }

        const orders = await Order.find().sort({ date: -1 });
        res.json(orders);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});
// Получить заказы конкретного клиента
app.get('/api/orders/user/:userId', async (req, res) => {
    try {
        const { userId } = req.params;

        if (!mongoose.Types.ObjectId.isValid(userId)) {
            return res.status(400).json({ error: 'Некорректный ID клиента' });
        }

        const orders = await Order.find({ userId }).sort({ date: -1 });
        res.json(orders);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// Регистрация клиента
app.post('/api/users', async (req, res) => {
    try {
        const { name, phone, address } = req.body;

        if (!name || !name.trim()) {
            return res.status(400).json({ error: 'Имя обязательно' });
        }

        const user = await User.create({
            name: name.trim(),
            phone: String(phone || '').trim(),
            address: String(address || '').trim()
        });

        res.status(201).json(user);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// Получить клиентов (требуется административный ключ)
app.get('/api/users', async (req, res) => {
    try {
        const adminKey = process.env.ADMIN_API_KEY;
        if (!adminKey || req.headers['x-admin-key'] !== adminKey) {
            return res.status(401).json({ error: 'Unauthorized' });
        }

        const users = await User.find().sort({ createdAt: -1 });
        res.json(users);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// Получить весь каталог
app.get('/api/products', async (req, res) => {
    try {
        const products = await Product.find().sort({ id: 1 });
        res.json(products);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// Получить один товар по числовому ID
app.get('/api/products/:id', async (req, res) => {
    try {
        const product = await Product.findOne({
            id: Number(req.params.id)
        });
        if (!product) return res.status(404).json({ error: 'Product not found' });
        res.json(product);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// Первоначальная загрузка каталога.
// Не перезаписывает уже существующие товары.
app.post('/api/products/bulk', async (req, res) => {
    try {
        if (!Array.isArray(req.body) || req.body.length === 0) {
            return res.status(400).json({ error: 'Expected a non-empty array' });
        }

        const operations = req.body.map(product => {
            if (!Number.isInteger(Number(product.id))) {
                throw new Error('Every product must have a numeric id');
            }

            return {
                updateOne: {
                    filter: { id: Number(product.id) },
                    update: { $setOnInsert: product },
                    upsert: true
                }
            };
        });

        const result = await Product.bulkWrite(operations);
        res.json({
            message: 'Catalog imported',
            inserted: result.upsertedCount
        });
    } catch (err) {
        res.status(400).json({ error: err.message });
    }
});

// Добавить товар
app.post('/api/products', async (req, res) => {
    try {
        const product = await Product.findOneAndUpdate(
            { id: Number(req.body.id) },
            { $set: req.body },
            { upsert: true, new: true, runValidators: true }
        );
        res.status(201).json(product);
    } catch (err) {
        res.status(400).json({ error: err.message });
    }
});

// Изменить товар
app.put('/api/products/:id', async (req, res) => {
    try {
        const product = await Product.findOneAndUpdate(
            { id: Number(req.params.id) },
            { $set: req.body },
            { new: true, runValidators: true }
        );
        if (!product) return res.status(404).json({ error: 'Product not found' });
        res.json(product);
    } catch (err) {
        res.status(400).json({ error: err.message });
    }
});

// Удалить товар
app.delete('/api/products/:id', async (req, res) => {
    try {
        const product = await Product.findOneAndDelete({
            id: Number(req.params.id)
        });
        if (!product) return res.status(404).json({ error: 'Product not found' });
        res.json({ message: 'Product deleted' });
    } catch (err) {
        res.status(400).json({ error: err.message });
    }
});

mongoose.connect(process.env.MONGODB_URI)
    .then(() => console.log('MongoDB connected'))
    .catch(err => console.error('MongoDB error:', err.message));

const PORT = process.env.PORT || 3000;


// Официальный курс USD от Центрального банка Узбекистана
let cachedUsdRate = null;
let cachedRateDate = null;

app.get('/api/exchange-rate', async (req, res) => {
    try {
        const response = await fetch(
            'https://cbu.uz/ru/arkhiv-kursov-valyut/json/USD/'
        );
        if (!response.ok) throw new Error('CBU request failed');

        const data = await response.json();
        const usd = Array.isArray(data)
            ? data.find(item => item.Ccy === 'USD')
            : null;

        const rate = Number(usd?.Rate);
        if (!Number.isFinite(rate) || rate <= 0) {
            throw new Error('Invalid USD rate');
        }

        cachedUsdRate = rate;
        cachedRateDate = usd.Date || null;

        res.json({ rate: cachedUsdRate, date: cachedRateDate, source: 'CBU' });
    } catch (err) {
        if (cachedUsdRate) {
            return res.json({
                rate: cachedUsdRate,
                date: cachedRateDate,
                source: 'CBU-cache'
            });
        }
        res.status(503).json({ error: 'Exchange rate temporarily unavailable' });
    }
});

app.listen(PORT, '0.0.0.0', () => {
    console.log(`Elit-Techno server running on port ${PORT}`);
});


