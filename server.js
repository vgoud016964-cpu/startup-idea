import express from 'express';
import mongoose from 'mongoose';
import cors from 'cors';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import multer from 'multer';
import ImageKit, { toFile } from '@imagekit/nodejs';
import webpush from 'web-push';
import { timingSafeEqual } from 'node:crypto';

const app = express();

const rawAdminEmails =
  process.env.ADMIN_EMAILS || process.env.ADMIN_EMAIL || 'vgoud016964@gmail.com';

const ADMIN_EMAILS = new Set(
  rawAdminEmails
    .split(',')
    .map((email) => email.trim().toLowerCase())
    .filter(Boolean)
);

const PRIMARY_ADMIN_EMAIL = [...ADMIN_EMAILS][0] || 'vgoud016964@gmail.com';

const hasAdminPasswordConfig = Boolean(process.env.ADMIN_PASSWORDS_JSON?.trim());
const ADMIN_PASSWORDS = new Map();
if (hasAdminPasswordConfig) {
  let configuredPasswords;
  try {
    configuredPasswords = JSON.parse(process.env.ADMIN_PASSWORDS_JSON);
  } catch {
    throw new Error('ADMIN_PASSWORDS_JSON must contain a valid JSON object.');
  }
  if (
    !configuredPasswords ||
    typeof configuredPasswords !== 'object' ||
    Array.isArray(configuredPasswords)
  ) {
    throw new Error('ADMIN_PASSWORDS_JSON must contain an email-to-password JSON object.');
  }

  for (const [email, password] of Object.entries(configuredPasswords)) {
    const cleanEmail = email.trim().toLowerCase();
    if (!ADMIN_EMAILS.has(cleanEmail) || typeof password !== 'string' || password.length < 12) {
      throw new Error('ADMIN_PASSWORDS_JSON must use allowed admin emails and passwords of at least 12 characters.');
    }
    ADMIN_PASSWORDS.set(cleanEmail, password);
  }
}

function isAdminEmail(email) {
  return Boolean(email && ADMIN_EMAILS.has(String(email).trim().toLowerCase()));
}

function matchesAdminPassword(provided, expected) {
  if (typeof provided !== 'string' || typeof expected !== 'string') return false;
  const providedBuffer = Buffer.from(provided);
  const expectedBuffer = Buffer.from(expected);
  return providedBuffer.length === expectedBuffer.length &&
    timingSafeEqual(providedBuffer, expectedBuffer);
}

const allowedOrigins = [
  'https://vgoud016964-cpu.github.io',
  process.env.FRONTEND_URL,
].filter(Boolean);

app.use(
  cors({
    origin(origin, callback) {
      if (!origin || allowedOrigins.includes(origin)) {
        return callback(null, true);
      }
      return callback(new Error('Origin not allowed by CORS'));
    },
  })
);

app.use(express.json({ limit: '10mb' }));

const imagekit = process.env.IMAGEKIT_PRIVATE_KEY
  ? new ImageKit({ privateKey: process.env.IMAGEKIT_PRIVATE_KEY })
  : null;

const vapidKeys =
  process.env.VAPID_PUBLIC_KEY && process.env.VAPID_PRIVATE_KEY
    ? {
        publicKey: process.env.VAPID_PUBLIC_KEY,
        privateKey: process.env.VAPID_PRIVATE_KEY,
      }
    : webpush.generateVAPIDKeys();

webpush.setVapidDetails(
  process.env.VAPID_EMAIL || 'mailto:vgoud016964@gmail.com',
  vapidKeys.publicKey,
  vapidKeys.privateKey
);

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024 },
});

const userSchema = new mongoose.Schema({
  name: { type: String, required: true, trim: true },
  email: {
    type: String,
    required: true,
    unique: true,
    lowercase: true,
    trim: true,
  },
  password: { type: String, required: true },
  createdAt: { type: Date, default: Date.now },
});
const User = mongoose.model('User', userSchema);

const dataSchema = new mongoose.Schema({
  email: {
    type: String,
    required: true,
    unique: true,
    lowercase: true,
    trim: true,
  },
  data: { type: mongoose.Schema.Types.Mixed, default: {} },
  pushSubscription: { type: mongoose.Schema.Types.Mixed, default: null },
});
const UserData = mongoose.model('UserData', dataSchema);

const catalogClients = new Set();
const liveClientsByEmail = new Map();
const liveAdminClients = new Set();

function writeLiveEvent(client, event, payload) {
  if (client.destroyed || client.writableEnded) return false;
  return client.write(`event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`);
}

function registerLiveClient(email, client) {
  const cleanEmail = String(email || '').toLowerCase().trim();
  if (!liveClientsByEmail.has(cleanEmail)) liveClientsByEmail.set(cleanEmail, new Set());
  liveClientsByEmail.get(cleanEmail).add(client);
  if (isAdminEmail(cleanEmail)) liveAdminClients.add(client);
}

function removeLiveClient(email, client) {
  const cleanEmail = String(email || '').toLowerCase().trim();
  const keys = cleanEmail ? [cleanEmail] : [...liveClientsByEmail.keys()];
  for (const key of keys) {
    const clients = liveClientsByEmail.get(key);
    clients?.delete(client);
    if (clients?.size === 0) liveClientsByEmail.delete(key);
  }
  liveAdminClients.delete(client);
}

function broadcastCatalog(items) {
  for (const client of catalogClients) {
    if (client.destroyed || client.writableEnded) {
      catalogClients.delete(client);
      continue;
    }
    writeLiveEvent(client, 'catalog', { items });
  }
}

function broadcastUserData(email, data) {
  const clients = liveClientsByEmail.get(String(email || '').toLowerCase().trim());
  if (!clients) return;
  for (const client of clients) {
    if (client.destroyed || client.writableEnded) {
      removeLiveClient(email, client);
      continue;
    }
    writeLiveEvent(client, 'user-data', { data });
  }
}

function broadcastAdminUpdate() {
  for (const client of liveAdminClients) {
    if (client.destroyed || client.writableEnded) {
      removeLiveClient('', client);
      continue;
    }
    writeLiveEvent(client, 'admin-update', {});
  }
}

async function sendRealPush(targetEmail, title, body) {
  try {
    const cleanEmail = String(targetEmail || '').toLowerCase().trim();
    if (!cleanEmail) return;
    const record = await UserData.findOne({ email: cleanEmail });
    if (!record?.pushSubscription?.endpoint) return;
    await webpush.sendNotification(
      record.pushSubscription,
      JSON.stringify({ title, body })
    );
  } catch (err) {
    if (err.statusCode === 404 || err.statusCode === 410) {
      await UserData.updateOne(
        { email: String(targetEmail).toLowerCase().trim() },
        { pushSubscription: null }
      );
      return;
    }
    console.error('Push notification failed:', err);
  }
}

async function notifyAllCustomers(title, body) {
  const users = await User.find({}, { email: 1 });
  await Promise.all(
    users
      .filter((user) => !isAdminEmail(user.email))
      .map((user) => sendRealPush(user.email, title, body))
  );
}

async function notifyAllAdmins(title, body) {
  for (const adminEmail of ADMIN_EMAILS) {
    await sendRealPush(adminEmail, title, body);
  }
}

function requireAuth(req, res, next) {
  const authHeader = req.headers.authorization || '';
  const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : null;
  if (!token) {
    return res.status(401).json({ message: 'Authentication required.' });
  }

  try {
    req.user = jwt.verify(token, process.env.JWT_SECRET);
    return next();
  } catch {
    return res.status(401).json({ message: 'Invalid or expired token.' });
  }
}

function requireAdmin(req, res, next) {
  requireAuth(req, res, () => {
    if (!isAdminEmail(req.user.email)) {
      return res.status(403).json({ message: 'Admin access only.' });
    }
    return next();
  });
}

app.get('/api/health', (req, res) => {
  res.status(200).json({ status: 'ok' });
});

app.get('/api/vapid-public-key', (req, res) => {
  res.status(200).json({ publicKey: vapidKeys.publicKey });
});

app.post('/api/push-subscribe', requireAuth, async (req, res) => {
  try {
    const { subscription } = req.body;
    await UserData.findOneAndUpdate(
      { email: req.user.email },
      { pushSubscription: subscription || null },
      { upsert: true, new: true }
    );
    if (subscription?.endpoint) {
      await sendRealPush(
        req.user.email,
        'SOLOCARE Connected',
        'Real background push notifications are active.'
      );
    }
    return res.status(200).json({ message: 'Push subscription saved' });
  } catch (error) {
    console.error(error);
    return res.status(500).json({ message: 'Failed to save push subscription.' });
  }
});

app.post('/api/register', async (req, res) => {
  try {
    const name = req.body.name?.trim();
    const email = req.body.email?.toLowerCase().trim();
    const password = req.body.password;

    if (!name || !email || !password) {
      return res
        .status(400)
        .json({ message: 'Name, email, and password are required.' });
    }
    if (password.length < 6) {
      return res
        .status(400)
        .json({ message: 'Password must be at least 6 characters.' });
    }
    if (isAdminEmail(email)) {
      return res.status(403).json({
        message: 'Admin accounts cannot be created here. Sign in with your admin credentials.',
      });
    }

    const existingUser = await User.findOne({ email });
    if (existingUser) {
      return res.status(400).json({ message: 'Account already exists.' });
    }

    const hashedPassword = await bcrypt.hash(password, 10);
    await new User({ name, email, password: hashedPassword }).save();
    await new UserData({
      email,
      data: { orders: [], serviceRequests: [], messages: [] },
    }).save();

    const token = jwt.sign({ email, name, isAdmin: false }, process.env.JWT_SECRET, {
      expiresIn: '7d',
    });
    return res
      .status(201)
      .json({ message: 'Account created', name, isAdmin: false, token });
  } catch (error) {
    console.error(error);
    return res.status(500).json({ message: 'Server error during registration.' });
  }
});

app.post('/api/login', async (req, res) => {
  try {
    const email = req.body.email?.toLowerCase().trim();
    const password = req.body.password;

    if (!email || !password) {
      return res
        .status(400)
        .json({ message: 'Email and password are required.' });
    }

    if (isAdminEmail(email) && hasAdminPasswordConfig) {
      const expectedPassword = ADMIN_PASSWORDS.get(email);
      if (!matchesAdminPassword(password, expectedPassword)) {
        return res.status(400).json({ message: 'Incorrect email or password.' });
      }

      const name = email.split('@')[0];
      const token = jwt.sign(
        { email, name, isAdmin: true },
        process.env.JWT_SECRET,
        { expiresIn: '7d' }
      );
      return res
        .status(200)
        .json({ message: 'Login successful', name, isAdmin: true, token });
    }

    const user = await User.findOne({ email });
    if (!user) {
      return res.status(400).json({ message: 'Incorrect email or password.' });
    }

    const isMatch = await bcrypt.compare(password, user.password);
    if (!isMatch) {
      return res.status(400).json({ message: 'Incorrect email or password.' });
    }

    const isAdmin = isAdminEmail(user.email);
    const token = jwt.sign(
      { email: user.email, name: user.name, isAdmin },
      process.env.JWT_SECRET,
      { expiresIn: '7d' }
    );
    return res
      .status(200)
      .json({ message: 'Login successful', name: user.name, isAdmin, token });
  } catch (error) {
    console.error(error);
    return res.status(500).json({ message: 'Server error during login.' });
  }
});

app.post('/api/reset-password', async (req, res) => {
  try {
    const email = req.body.email?.toLowerCase().trim();
    const newPassword = req.body.newPassword;

    if (!email || !newPassword) {
      return res
        .status(400)
        .json({ message: 'Email and new password are required.' });
    }
    if (isAdminEmail(email)) {
      return res.status(403).json({
        message: 'Admin passwords are managed in the Render environment settings.',
      });
    }
    if (newPassword.length < 6) {
      return res
        .status(400)
        .json({ message: 'New password must be at least 6 characters.' });
    }

    const user = await User.findOne({ email });
    if (!user) {
      return res.status(404).json({ message: 'No account found with this email.' });
    }

    user.password = await bcrypt.hash(newPassword, 10);
    await user.save();
    return res.status(200).json({ message: 'Password updated. Please sign in.' });
  } catch (error) {
    console.error(error);
    return res.status(500).json({ message: 'Server error resetting password.' });
  }
});

app.get('/api/catalog', requireAuth, async (req, res) => {
  try {
    const adminRecord = await UserData.findOne({ email: PRIMARY_ADMIN_EMAIL });
    return res.status(200).json({
      items: adminRecord?.data?.catalog || [],
      announcements: adminRecord?.data?.announcements || [],
    });
  } catch (error) {
    console.error(error);
    return res.status(500).json({ message: 'Failed to fetch catalog.' });
  }
});

app.get('/api/catalog/stream', requireAuth, async (req, res) => {
  let adminRecord;
  let userRecord;
  try {
    [adminRecord, userRecord] = await Promise.all([
      UserData.findOne({ email: PRIMARY_ADMIN_EMAIL }),
      UserData.findOne({ email: req.user.email }),
    ]);
  } catch (error) {
    console.error(error);
    return res.status(500).json({ message: 'Failed to load live updates.' });
  }

  res.status(200);
  res.set({
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache, no-transform',
    'X-Accel-Buffering': 'no',
  });
  res.flushHeaders();
  registerLiveClient(req.user.email, res);
  catalogClients.add(res);
  writeLiveEvent(res, 'catalog', { items: adminRecord?.data?.catalog || [] });
  writeLiveEvent(res, 'user-data', { data: userRecord?.data || {} });
  if (isAdminEmail(req.user.email)) writeLiveEvent(res, 'admin-update', {});

  const heartbeat = setInterval(() => {
    if (res.destroyed || res.writableEnded) {
      clearInterval(heartbeat);
      catalogClients.delete(res);
      removeLiveClient(req.user.email, res);
      return;
    }
    res.write(': keep-alive\n\n');
  }, 25000);

  res.on('close', () => {
    clearInterval(heartbeat);
    catalogClients.delete(res);
    removeLiveClient(req.user.email, res);
  });
});

app.post('/api/get-data', requireAuth, async (req, res) => {
  try {
    const userData = await UserData.findOne({ email: req.user.email });
    if (!userData) return res.status(200).json({});
    return res.status(200).json(userData.data || {});
  } catch (error) {
    console.error(error);
    return res.status(500).json({ message: 'Server error fetching data.' });
  }
});

app.post('/api/save-data', requireAuth, async (req, res) => {
  try {
    const { data } = req.body;
    const prev = await UserData.findOne({ email: req.user.email });
    const oldData = prev?.data || {};
    const savedData = data ?? {};

    await UserData.findOneAndUpdate(
      { email: req.user.email },
      { data: savedData },
      { upsert: true, new: true }
    );
    broadcastUserData(req.user.email, savedData);

    let adminNeedsRefresh = false;
    if (!isAdminEmail(req.user.email) && data) {
      if ((data.orders?.length || 0) > (oldData.orders?.length || 0)) {
        const latest = data.orders[data.orders.length - 1];
        const qtyLabel = latest.qty ? ` x${latest.qty}` : '';
        void notifyAllAdmins(
          'New Customer Order',
          `${req.user.name} ordered: ${latest.name}${qtyLabel}`
        ).catch((error) => console.error('Failed to notify admins about an order:', error));
        adminNeedsRefresh = true;
      }
      if (
        (data.serviceRequests?.length || 0) >
        (oldData.serviceRequests?.length || 0)
      ) {
        const latest = data.serviceRequests[data.serviceRequests.length - 1];
        void notifyAllAdmins(
          'New Service Request',
          `${req.user.name} requested: ${latest.service}`
        ).catch((error) => console.error('Failed to notify admins about a service request:', error));
        adminNeedsRefresh = true;
      }
      if ((data.messages?.length || 0) > (oldData.messages?.length || 0)) {
        const latest = data.messages[data.messages.length - 1];
        if (latest.from === 'user') {
          void notifyAllAdmins(`Message from ${req.user.name}`, latest.text)
            .catch((error) => console.error('Failed to notify admins about a message:', error));
          adminNeedsRefresh = true;
        }
      }
      if (data.sosTriggeredAt && data.sosTriggeredAt !== oldData.sosTriggeredAt) {
        void notifyAllAdmins(
          'SOLOCARE SOS ALERT',
          `${req.user.name} triggered an emergency alert!`
        ).catch((error) => console.error('Failed to notify admins about an SOS alert:', error));
        adminNeedsRefresh = true;
      }
    }
    if (adminNeedsRefresh) broadcastAdminUpdate();

    return res.status(200).json({ message: 'Data saved successfully' });
  } catch (error) {
    console.error(error);
    return res.status(500).json({ message: 'Server error saving data.' });
  }
});

app.post('/api/delete-message', requireAuth, async (req, res) => {
  try {
    const isAdmin = isAdminEmail(req.user.email);
    const customerEmail = String(req.body.customerEmail || '').toLowerCase().trim();
    const email = isAdmin ? customerEmail : req.user.email;
    const index = Number(req.body.index);
    const expected = req.body.message;

    if (isAdmin && !customerEmail) {
      return res.status(400).json({ message: 'Select a customer conversation.' });
    }
    if (
      !Number.isInteger(index) ||
      index < 0 ||
      !expected ||
      typeof expected !== 'object'
    ) {
      return res.status(400).json({ message: 'Invalid message selection.' });
    }

    const record = await UserData.findOne({ email });
    if (!record) return res.status(404).json({ message: 'Conversation not found.' });

    const data = record.data || {};
    const messages = Array.isArray(data.messages) ? data.messages : [];
    const message = messages[index];
    if (!message) return res.status(404).json({ message: 'Message not found.' });
    if (
      message.from !== expected.from ||
      message.text !== expected.text ||
      message.time !== expected.time ||
      (expected.id && message.id !== expected.id)
    ) {
      return res.status(409).json({ message: 'Conversation changed. Please try again.' });
    }
    const ownMessageType = isAdmin ? 'admin' : 'user';
    if (message.from !== ownMessageType) {
      return res.status(403).json({ message: 'You can delete only your own messages.' });
    }

    messages.splice(index, 1);
    data.messages = messages;
    await UserData.findOneAndUpdate(
      { email },
      { data },
      { upsert: true, new: true }
    );
    broadcastUserData(email, data);
    broadcastAdminUpdate();

    return res.status(200).json({ messages });
  } catch (error) {
    console.error(error);
    return res.status(500).json({ message: 'Failed to delete message.' });
  }
});

app.post('/api/remove-order', requireAuth, async (req, res) => {
  try {
    const index = Number(req.body.index);
    const record = await UserData.findOne({ email: req.user.email });
    const current = record?.data || {};
    const orders = Array.isArray(current.orders) ? current.orders : [];

    if (!Number.isInteger(index) || index < 0 || index >= orders.length) {
      return res.status(400).json({ message: 'Invalid order index.' });
    }

    const removed = orders[index];
    orders.splice(index, 1);
    current.orders = orders;

    await UserData.findOneAndUpdate(
      { email: req.user.email },
      { data: current },
      { upsert: true, new: true }
    );

    if (!isAdminEmail(req.user.email)) {
      const qtyLabel = removed?.qty ? ` x${removed.qty}` : '';
      await notifyAllAdmins(
        'Customer Order Cancelled',
        `${req.user.name} removed: ${removed?.name || 'Order'}${qtyLabel}`
      );
    }

    return res.status(200).json({ message: 'Order removed', orders });
  } catch (error) {
    console.error(error);
    return res.status(500).json({ message: 'Failed to remove order.' });
  }
});

app.post(
  '/api/upload',
  requireAdmin,
  upload.single('image'),
  async (req, res) => {
    try {
      if (!req.file) {
        return res.status(400).json({ message: 'No image file provided.' });
      }
      if (!imagekit) {
        return res
          .status(503)
          .json({ message: 'Image upload is not configured.' });
      }

      const result = await imagekit.files.upload({
        file: await toFile(req.file.buffer, req.file.originalname),
        fileName: req.file.originalname,
        folder: '/solocare_catalog',
      });
      return res.status(200).json({ url: result.url });
    } catch (error) {
      console.error(error);
      return res.status(500).json({ message: 'Image upload failed.' });
    }
  }
);

app.get('/api/admin/overview', requireAdmin, async (req, res) => {
  try {
    const users = await User.find({}, { password: 0 }).sort({ createdAt: -1 });
    const allData = await UserData.find({});
    const dataMap = new Map(allData.map((d) => [d.email, d.data || {}]));
    const adminData = dataMap.get(PRIMARY_ADMIN_EMAIL) || {};

    const customers = users
      .filter((u) => !isAdminEmail(u.email))
      .map((u) => {
        const d = dataMap.get(u.email) || {};
        return {
          name: u.name,
          email: u.email,
          createdAt: u.createdAt,
          contactName: d.contactName || '',
          contactPhone: d.contactPhone || '',
          lastLocation: d.lastLocation || null,
          orders: d.orders || [],
          serviceRequests: d.serviceRequests || [],
          messages: d.messages || [],
        };
      });

    return res.status(200).json({
      customers,
      catalog: adminData.catalog || [],
      announcements: adminData.announcements || [],
    });
  } catch (error) {
    console.error(error);
    return res.status(500).json({ message: 'Failed to load admin data.' });
  }
});

app.post('/api/admin/catalog/item', requireAdmin, async (req, res) => {
  try {
    const { item } = req.body;
    if (
      !item ||
      typeof item !== 'object' ||
      typeof item.name !== 'string' ||
      !item.name.trim()
    ) {
      return res.status(400).json({ message: 'A named catalog item is required.' });
    }

    const savedItem = { ...item, id: new mongoose.Types.ObjectId().toString(), image: '' };
    const record = await UserData.findOneAndUpdate(
      { email: PRIMARY_ADMIN_EMAIL },
      { $push: { 'data.catalog': savedItem } },
      { upsert: true, new: true }
    );
    const catalog = record?.data?.catalog || [];
    broadcastCatalog(catalog);
    void notifyAllCustomers(
      'New product available',
      `${savedItem.name} was added to the SOLOCARE catalog.`
    ).catch((error) => console.error('Failed to notify customers about a new product:', error));

    return res.status(200).json({ item: savedItem });
  } catch (error) {
    console.error(error);
    return res.status(500).json({ message: 'Failed to add catalog item.' });
  }
});

app.post('/api/admin/catalog/item/image', requireAdmin, async (req, res) => {
  try {
    const { itemId, image } = req.body;
    if (typeof itemId !== 'string' || typeof image !== 'string' || !image.trim()) {
      return res.status(400).json({ message: 'A catalog item and image URL are required.' });
    }

    const record = await UserData.findOneAndUpdate(
      { email: PRIMARY_ADMIN_EMAIL, 'data.catalog.id': itemId },
      { $set: { 'data.catalog.$.image': image } },
      { new: true }
    );
    if (!record) return res.status(404).json({ message: 'Catalog item not found.' });

    broadcastCatalog(record.data?.catalog || []);
    return res.status(200).json({ message: 'Catalog image updated.' });
  } catch (error) {
    console.error(error);
    return res.status(500).json({ message: 'Failed to update catalog image.' });
  }
});

app.post('/api/admin/catalog', requireAdmin, async (req, res) => {
  try {
    const { catalog } = req.body;
    if (
      !Array.isArray(catalog) ||
      catalog.some((item) => !item || typeof item !== 'object' || typeof item.name !== 'string')
    ) {
      return res.status(400).json({ message: 'Catalog must be an array of named items.' });
    }

    const record = await UserData.findOne({ email: PRIMARY_ADMIN_EMAIL });
    const current = record?.data || {};
    const previousCatalog = Array.isArray(current.catalog) ? current.catalog : [];
    const availableItems = new Map();
    for (const item of previousCatalog) {
      if (!item || typeof item !== 'object') continue;
      const key = JSON.stringify([item.name, Number(item.price || 0), item.image || '']);
      availableItems.set(key, (availableItems.get(key) || 0) + 1);
    }

    const addedItems = [];
    for (const item of catalog) {
      const key = JSON.stringify([item.name, Number(item.price || 0), item.image || '']);
      const count = availableItems.get(key) || 0;
      if (count > 0) {
        availableItems.set(key, count - 1);
      } else {
        addedItems.push(item);
      }
    }

    current.catalog = catalog;
    await UserData.findOneAndUpdate(
      { email: PRIMARY_ADMIN_EMAIL },
      { data: current },
      { upsert: true, new: true }
    );
    broadcastCatalog(current.catalog);
    for (const item of addedItems) {
      void notifyAllCustomers(
        'New product available',
        `${item.name || 'A new item'} was added to the SOLOCARE catalog.`
      ).catch((error) => console.error('Failed to notify customers about a new product:', error));
    }
    return res.status(200).json({ message: 'Catalog updated' });
  } catch (error) {
    console.error(error);
    return res.status(500).json({ message: 'Failed to update catalog.' });
  }
});

app.post('/api/admin/broadcast', requireAdmin, async (req, res) => {
  try {
    const title = String(req.body.title || 'SOLOCARE Announcement').trim();
    const message = String(req.body.message || '').trim();
    if (!message) {
      return res.status(400).json({ message: 'Broadcast message is required.' });
    }

    const record = await UserData.findOne({ email: PRIMARY_ADMIN_EMAIL });
    const current = record?.data || {};
    current.announcements = current.announcements || [];
    current.announcements.unshift({
      title,
      message,
      createdAt: new Date().toLocaleString('en-IN'),
    });
    current.announcements = current.announcements.slice(0, 10);

    await UserData.findOneAndUpdate(
      { email: PRIMARY_ADMIN_EMAIL },
      { data: current },
      { upsert: true, new: true }
    );

    const users = await User.find({}, { email: 1 });
    for (const u of users) {
      if (!isAdminEmail(u.email)) {
        await sendRealPush(u.email, title, message);
      }
    }

    return res.status(200).json({
      message: 'Broadcast sent',
      announcements: current.announcements,
    });
  } catch (error) {
    console.error(error);
    return res.status(500).json({ message: 'Failed to send broadcast.' });
  }
});

app.post('/api/admin/delete-broadcast', requireAdmin, async (req, res) => {
  try {
    const index = Number(req.body.index);
    const record = await UserData.findOne({ email: PRIMARY_ADMIN_EMAIL });
    const current = record?.data || {};
    const announcements = Array.isArray(current.announcements)
      ? current.announcements
      : [];

    if (!Number.isInteger(index) || index < 0 || index >= announcements.length) {
      return res.status(400).json({ message: 'Invalid announcement index.' });
    }

    announcements.splice(index, 1);
    current.announcements = announcements;

    await UserData.findOneAndUpdate(
      { email: PRIMARY_ADMIN_EMAIL },
      { data: current },
      { upsert: true, new: true }
    );

    return res.status(200).json({ message: 'Announcement deleted', announcements });
  } catch (error) {
    console.error(error);
    return res.status(500).json({ message: 'Failed to delete announcement.' });
  }
});

app.post('/api/admin/update-customer', requireAdmin, async (req, res) => {
  try {
    const { customerEmail, orders, serviceRequests, messages } = req.body;
    const email = String(customerEmail || '').toLowerCase().trim();
    const record = await UserData.findOne({ email });
    const current = record?.data || {};
    let orderChanged = false;
    let serviceChanged = false;
    let newAdminMessage = null;

    if (orders !== undefined) {
      current.orders = orders;
      orderChanged = true;
    }
    if (serviceRequests !== undefined) {
      current.serviceRequests = serviceRequests;
      serviceChanged = true;
    }
    if (messages !== undefined) {
      const oldLen = current.messages?.length || 0;
      current.messages = messages;
      if (messages.length > oldLen) {
        const latest = messages[messages.length - 1];
        if (latest.from === 'admin') newAdminMessage = latest.text;
      }
    }

    await UserData.findOneAndUpdate(
      { email },
      { data: current },
      { upsert: true, new: true }
    );
    broadcastUserData(email, current);
    broadcastAdminUpdate();
    if (orderChanged) {
      void sendRealPush(
        email,
        'SOLOCARE Order Update',
        'Your order status was updated by Admin.'
      ).catch((error) => console.error('Failed to send order update notification:', error));
    }
    if (serviceChanged) {
      void sendRealPush(
        email,
        'SOLOCARE Service Update',
        'Your service request status was updated by Admin.'
      ).catch((error) => console.error('Failed to send service update notification:', error));
    }
    if (newAdminMessage) {
      void sendRealPush(email, 'New Message from Admin', newAdminMessage)
        .catch((error) => console.error('Failed to send message notification:', error));
    }
    return res.status(200).json({ message: 'Customer updated' });
  } catch (error) {
    console.error(error);
    return res.status(500).json({ message: 'Failed to update customer.' });
  }
});

app.post('/api/admin/delete-customer', requireAdmin, async (req, res) => {
  try {
    const email = req.body.email?.toLowerCase().trim();
    if (!email || isAdminEmail(email)) {
      return res.status(400).json({ message: 'Invalid customer email.' });
    }
    await User.deleteOne({ email });
    await UserData.deleteOne({ email });
    return res.status(200).json({ message: 'Customer deleted' });
  } catch (error) {
    console.error(error);
    return res.status(500).json({ message: 'Failed to delete customer.' });
  }
});

const PORT = process.env.PORT || 10000;

mongoose
  .connect(process.env.MONGO_URI)
  .then(() => {
    console.log('MongoDB connected successfully');
    console.log('Loaded admin count:', ADMIN_EMAILS.size);
    app.listen(PORT, () => console.log(`SOLOCARE API running on port ${PORT}`));
  })
  .catch((err) => console.error('MongoDB connection error:', err));
