const express = require('express');
const cors = require('cors');
const multer = require('multer');
const cloudinary = require('cloudinary').v2;
const fs = require('fs').promises;
const path = require('path');
const crypto = require('crypto');
const { dispatchChatAlert } = require('./utils/chatNotifications');
const {
  MAX_CHAT_IMAGE_BYTES,
  CHAT_REACTIONS,
  CHAT_IMAGE_MIMES,
  validateChatImage,
  chatImageFolder,
  validSeenIds
} = require('./utils/chatFeatures');
const { getDatabase } = require('./db/mongodb');
require('dotenv').config();

const app = express();
const port = process.env.PORT || 3001;

// Middleware
app.use(cors());
app.use(express.json());

// PR previews can inherit production Cloudinary credentials. Preserve read
// access for previews, but block destructive image/album operations.
app.use((req, res, next) => {
  if (process.env.IS_PULL_REQUEST === 'true' &&
      !['GET', 'HEAD', 'OPTIONS'].includes(req.method) &&
      (/^\/images(?:\/|$)/.test(req.path) || /^\/albums(?:\/|$)/.test(req.path))) {
    return res.status(403).json({ error: 'Media changes are disabled in the preview' });
  }
  next();
});


// Cloudinary Configuration
cloudinary.config({
  cloud_name: process.env.CLOUDINARY_CLOUD_NAME,
  api_key: process.env.CLOUDINARY_API_KEY,
  api_secret: process.env.CLOUDINARY_API_SECRET
});

// Multer Setup (Memory Storage)
const storage = multer.memoryStorage();
const upload = multer({ storage });

// --- ROUTES ---

// 1. Auth Check
app.post('/auth', (req, res) => {
  const { password } = req.body;
  if (password === process.env.ADMIN_PASSWORD) {
    return res.json({ success: true, token: 'authenticated_session' });
  }
  return res.status(401).json({ success: false, message: 'Invalid password' });
});

// 1b. Health Check (Keep-Alive)
app.get('/health', (req, res) => {
  res.status(200).send('OK');
});

// 1c. Debug Status (Enhanced)
app.get('/debug-status', async (req, res) => {
  res.json({ status: 'OK', time: new Date().toISOString() });
});

// 1d. Full Debug Dump (For User Diagnostics)
app.get('/debug-dump', async (req, res) => {
  res.header('Cache-Control', 'no-store');
  try {
    console.log('=== DEBUG DUMP REQUESTED ===');

    // Get all folders
    const foldersResult = await cloudinary.api.sub_folders('photo-slider-app', { max_results: 500 });

    // Get all resources (including their folders)
    const imagesResult = await cloudinary.api.resources({
      type: 'upload',
      prefix: 'photo-slider-app/',
      max_results: 500,
      context: true
    });

    // Group images by folder
    const imagesByFolder = {};
    imagesResult.resources.forEach(img => {
      const folderPath = img.folder || 'root';
      if (!imagesByFolder[folderPath]) {
        imagesByFolder[folderPath] = [];
      }
      imagesByFolder[folderPath].push({
        public_id: img.public_id,
        created_at: img.created_at
      });
    });

    res.json({
      timestamp: new Date().toISOString(),
      total_folders: foldersResult.folders.length,
      folders: foldersResult.folders.map(f => f.name),
      total_resources: imagesResult.resources.length,
      images_by_folder: imagesByFolder,
      recent_images: imagesResult.resources.slice(0, 10).map(img => ({
        public_id: img.public_id,
        folder: img.folder,
        created_at: img.created_at,
        url: img.secure_url
      }))
    });
  } catch (error) {
    console.error('Debug dump error:', error);
    res.status(500).json({ error: error.message, stack: error.stack });
  }
});

// 2. Get Images (from specific folder or root)
app.get('/images', async (req, res) => {
  const { folder, limit } = req.query;
  const prefix = folder && folder !== 'All'
    ? `photo-slider-app/${folder}/`
    : 'photo-slider-app/';

  res.header('Cache-Control', 'no-store');

  try {
    const result = await cloudinary.api.resources({
      type: 'upload',
      prefix: prefix,
      context: true,
      max_results: 500,
      direction: 'desc'
    });

    const images = result.resources.map(img => ({
      id: img.public_id,
      url: img.secure_url,
      title: img.context?.custom?.title || '',
      description: img.context?.custom?.description || '',
      title: img.context?.custom?.title || '',
      description: img.context?.custom?.description || '',
      createdAt: img.context?.custom?.date ? new Date(img.context.custom.date).toISOString() : img.created_at
    }));

    res.json(images);
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: 'Failed to fetch images' });
  }
});

// 2b. Get Albums (Folders)
app.get('/albums', async (req, res) => {
  res.header('Cache-Control', 'no-store');
  try {
    const result = await cloudinary.api.resources({
      type: 'upload',
      prefix: 'photo-slider-app/',
      max_results: 500
    });

    const folderSet = new Set();
    result.resources.forEach(resource => {
      const parts = resource.public_id.split('/');
      if (parts.length >= 2) {
        const albumName = parts[1];
        if (albumName) {
          folderSet.add(albumName);
        }
      }
    });

    const albums = Array.from(folderSet).sort();
    res.json(albums);
  } catch (error) {
    console.error(error);
    if (error.error && error.error.http_code === 404) {
      return res.json([]);
    }
    res.status(500).json({ error: 'Failed to fetch albums' });
  }
});

// 3. Upload Image
app.post('/images/upload', upload.single('image'), (req, res) => {
  const { title, description, folder } = req.body;
  const file = req.file;

  if (!file) return res.status(400).json({ error: 'No image file provided' });
  if (req.headers['x-admin-password'] !== process.env.ADMIN_PASSWORD) {
    return res.status(401).json({ error: 'Unauthorized' });
  }

  const cloudinaryFolder = folder && folder !== 'All'
    ? `photo-slider-app/${folder}`
    : 'photo-slider-app';

  const uploadStream = cloudinary.uploader.upload_stream(
    {
      folder: cloudinaryFolder,
      context: `title=${title}|description=${description}|date=${req.body.date || ''}`
    },
    (error, result) => {
      if (error) {
        console.error(error);
        return res.status(500).json({ error: 'Upload failed' });
      }
      res.json({
        success: true,
        image: {
          id: result.public_id,
          url: result.secure_url,
          title,
          description
        }
      });
    }
  );

  const bufferStream = require('stream').Readable.from(file.buffer);
  bufferStream.pipe(uploadStream);
});

// 3b. Batch Delete Images
app.post('/images/delete-batch', async (req, res) => {
  const { ids } = req.body;
  if (req.headers['x-admin-password'] !== process.env.ADMIN_PASSWORD) {
    return res.status(401).json({ error: 'Unauthorized' });
  }
  if (!ids || !Array.isArray(ids) || ids.length === 0) {
    return res.status(400).json({ error: 'No IDs provided' });
  }
  try {
    const result = await cloudinary.api.delete_resources(ids);
    res.json({ success: true, message: `Deleted ${ids.length} images` });
  } catch (error) {
    console.error('Batch Delete Error:', error);
    res.status(500).json({ error: 'Failed to delete images', details: error.message });
  }
});

// 4. Delete Image (Single)
app.delete('/images/:id', async (req, res) => {
  const { id } = req.params;
  if (req.headers['x-admin-password'] !== process.env.ADMIN_PASSWORD) {
    return res.status(401).json({ error: 'Unauthorized' });
  }
  try {
    await cloudinary.uploader.destroy(id);
    res.json({ success: true, message: 'Image deleted' });
  } catch (error) {
    console.error('Single Delete Error:', error);
    res.status(500).json({ error: 'Failed to delete image' });
  }
});

// 5. Delete Album (Folder)
app.delete('/albums/:name', async (req, res) => {
  const { name } = req.params;
  if (req.headers['x-admin-password'] !== process.env.ADMIN_PASSWORD) {
    return res.status(401).json({ error: 'Unauthorized' });
  }
  const folderPath = `photo-slider-app/${name}`;
  try {
    await cloudinary.api.delete_resources_by_prefix(folderPath + '/');
    await cloudinary.api.delete_folder(folderPath);
    res.json({ success: true, message: 'Album deleted' });
  } catch (error) {
    console.error('Delete Album Error:', error);
    res.status(500).json({ error: 'Failed to delete album', details: error.message });
  }
});

// 4b. Update Image Metadata (Title, Description, Date)
app.patch('/images/:id', async (req, res) => {
  const { id } = req.params;
  const { title, description, date } = req.body;
  if (req.headers['x-admin-password'] !== process.env.ADMIN_PASSWORD) {
    return res.status(401).json({ error: 'Unauthorized' });
  }
  try {
    const contextParts = [];
    if (title !== undefined) contextParts.push(`title=${title}`);
    if (description !== undefined) contextParts.push(`description=${description}`);
    if (date !== undefined) contextParts.push(`date=${date}`);
    if (contextParts.length === 0) {
      return res.status(400).json({ error: 'No fields to update' });
    }
    const result = await cloudinary.uploader.explicit(id, {
      type: 'upload',
      context: contextParts.join('|')
    });
    res.json({ success: true, context: result.context });
  } catch (error) {
    console.error('Update Image Error:', error);
    res.status(500).json({ error: 'Failed to update image' });
  }
});

// 6. Rename Album (Folder)
app.patch('/albums/:name', async (req, res) => {
  const { name } = req.params;
  const { newName } = req.body;

  if (req.headers['x-admin-password'] !== process.env.ADMIN_PASSWORD) {
    return res.status(401).json({ error: 'Unauthorized' });
  }
  if (!newName || !newName.trim()) return res.status(400).json({ error: 'New name required' });

  const oldPath = `photo-slider-app/${name}`;
  const newPath = `photo-slider-app/${newName.trim()}`;

  try {
    const result = await cloudinary.api.resources({
      type: 'upload',
      prefix: oldPath + '/',
      max_results: 500,
      context: true
    });

    if (result.resources.length === 0) {
      return res.status(404).json({ error: 'Album empty or not found' });
    }

    const movedImages = [];
    for (const img of result.resources) {
      const filename = img.public_id.split('/').pop();
      const newPublicId = `${newPath}/${filename}`;
      const uploaded = await cloudinary.uploader.upload(img.secure_url, {
        public_id: newPublicId,
        resource_type: 'image',
        overwrite: false,
        context: img.context
      });
      movedImages.push({ old: img.public_id, new: uploaded.public_id });
    }

    for (const moved of movedImages) {
      await cloudinary.uploader.destroy(moved.old);
    }

    try {
      await cloudinary.api.delete_folder(oldPath);
    } catch (e) {
      console.warn('Folder delete warning:', e.message);
    }

    await new Promise(resolve => setTimeout(resolve, 2000));

    res.json({
      success: true,
      newName: newName.trim(),
      movedCount: movedImages.length
    });
  } catch (error) {
    console.error('Error:', error.message);
    res.status(500).json({ error: 'Rename failed', details: error.message });
  }
});

const webpush = require('web-push');
const cron = require('node-cron');
// Remove fs/path usages in logic, but still imported for file streams maybe
const { readJson, writeJson } = require('./utils/CloudinaryStorage');

// VAPID Config
const publicVapidKey = process.env.NEXT_PUBLIC_VAPID_PUBLIC_KEY;
const privateVapidKey = process.env.VAPID_PRIVATE_KEY;

if (publicVapidKey && privateVapidKey) {
  webpush.setVapidDetails(
    'mailto:test@test.com',
    publicVapidKey,
    privateVapidKey
  );
}

// Data Stores (Cloudinary Public IDs) - Legacy local files
const SUBS_FILE = 'subscriptions.json';
const REMINDERS_FILE = 'reminders.json';

// --- Reminder Routes ---

// Subscribe for Notifications (MongoDB)
app.post('/subscribe', async (req, res) => {
  const subscription = req.body;

  try {
    const db = await getDatabase();
    const subsCollection = db.collection('subscriptions');

    // Upsert subscription
    await subsCollection.updateOne(
      { endpoint: subscription.endpoint },
      { $set: { ...subscription, updatedAt: new Date() } },
      { upsert: true }
    );

    res.status(201).json({});
  } catch (err) {
    console.error('Subscribe Error:', err);
    res.status(500).json({ error: 'Failed to save subscription' });
  }
});

// Create Reminder (MongoDB)
app.post('/reminders', async (req, res) => {
  // Auth check
  if (req.headers['x-admin-password'] !== process.env.ADMIN_PASSWORD) {
    return res.status(401).json({ error: 'Unauthorized' });
  }

  const { message, time, repeatInterval } = req.body;
  if (!message || !time) return res.status(400).json({ error: 'Missing fields' });

  try {
    const db = await getDatabase();
    const newReminder = {
      id: Date.now().toString(),
      message,
      time,
      sent: false,
      isActive: true, // Default to active
      repeatInterval: repeatInterval ? parseInt(repeatInterval) : 0, // 0 means one-time
      createdAt: new Date(),
      updatedAt: new Date()
    };
    await db.collection('reminders').insertOne(newReminder);
    res.json(newReminder);
  } catch (err) {
    console.error('Create Reminder Error:', err);
    res.status(500).json({ error: 'Failed to create reminder' });
  }
});

// Toggle Reminder Active Status (MongoDB)
app.patch('/reminders/:id/toggle', async (req, res) => {
  if (req.headers['x-admin-password'] !== process.env.ADMIN_PASSWORD) {
    return res.status(401).json({ error: 'Unauthorized' });
  }
  const { isActive } = req.body;

  try {
    const db = await getDatabase();
    const collection = db.collection('reminders');
    const reminder = await collection.findOne({ id: req.params.id });

    if (reminder) {
      let updates = { isActive: isActive, updatedAt: new Date() };

      if (isActive) {
        updates.sent = false;
        if (reminder.repeatInterval > 0) {
          let nextTime = new Date(reminder.time);
          const now = new Date();
          if (nextTime <= now) {
            while (nextTime <= now) {
              nextTime = new Date(nextTime.getTime() + reminder.repeatInterval * 60000);
            }
            updates.time = nextTime.toISOString();
          }
        }
      }

      await collection.updateOne(
        { id: req.params.id },
        { $set: updates }
      );

      const updatedReminder = await collection.findOne({ id: req.params.id });
      processReminders().catch(e => console.error('Immediate check failed:', e));

      res.json({ success: true, reminder: updatedReminder });
    } else {
      res.status(404).json({ error: 'Not found' });
    }
  } catch (err) {
    console.error('Toggle Error:', err);
    res.status(500).json({ error: 'Failed' });
  }
});

// Get Reminders (MongoDB)
app.get('/reminders', async (req, res) => {
  if (req.headers['x-admin-password'] !== process.env.ADMIN_PASSWORD) {
    return res.status(401).json({ error: 'Unauthorized' });
  }
  try {
    const db = await getDatabase();
    const reminders = await db.collection('reminders').find({}).toArray();
    reminders.sort((a, b) => new Date(a.time) - new Date(b.time));
    res.json(reminders);
  } catch (err) {
    console.error('Get Reminders Error:', err);
    res.json([]);
  }
});

// Delete Reminder (MongoDB)
app.delete('/reminders/:id', async (req, res) => {
  if (req.headers['x-admin-password'] !== process.env.ADMIN_PASSWORD) {
    return res.status(401).json({ error: 'Unauthorized' });
  }
  try {
    const db = await getDatabase();
    await db.collection('reminders').deleteOne({ id: req.params.id });
    res.json({ success: true });
  } catch (err) {
    console.error('Delete Reminder Error:', err);
    res.status(500).json({ error: 'Failed' });
  }
});

// --- Reminder Logic (MongoDB) ---
async function processReminders() {
  const now = new Date();
  const logs = [];
  logs.push(`[System] Server Time (UTC): ${now.toISOString().split('.')[0].replace('T', ' ')}`);

  try {
    const db = await getDatabase();
    const remindersCollection = db.collection('reminders');
    const subsCollection = db.collection('subscriptions');

    // 1. Fetch data
    let reminders = await remindersCollection.find({}).toArray();
    let subs = await subsCollection.find({}).toArray();
    let modified = false;

    logs.push(`[Data] Loaded ${reminders.length} reminders, ${subs.length} subscriptions.`);

    // 2. Audit & Process
    for (const reminder of reminders) {
      const reminderTime = new Date(reminder.time);
      const isDue = reminderTime <= now;
      const timeDiff = Math.round((reminderTime - now) / 60000); // Minutes

      const status = !reminder.isActive ? 'INACTIVE ⚪'
        : reminder.sent ? 'ALREADY SENT ✅'
          : isDue ? 'DUE NOW 🔴'
            : `PENDING (in ${timeDiff}m) ⏳`;

      logs.push(`   - "${reminder.message}": ${status}`);

      if (reminder.isActive === false) continue;

      if (!reminder.sent && isDue) {
        const payload = JSON.stringify({
          title: 'SliderApp Reminder',
          body: reminder.message
        });

        let successCount = 0;
        await Promise.all(subs.map(async (sub) => {
          try {
            await webpush.sendNotification(sub, payload);
            successCount++;
          } catch (err) {
            // Remove invalid subscriptions (410 Gone, 404 Not Found)
            if (err.statusCode === 410 || err.statusCode === 404) {
              await subsCollection.deleteOne({ endpoint: sub.endpoint });
              logs.push(`   -> Removed stale sub (Client gone)`);
            }
          }
        }));

        logs.push(`   >>> PUSH SENT to ${successCount} devices! 🚀`);

        if (reminder.repeatInterval && reminder.repeatInterval > 0) {
          let nextTime = new Date(reminderTime.getTime() + reminder.repeatInterval * 60000);
          while (nextTime <= now) {
            nextTime = new Date(nextTime.getTime() + reminder.repeatInterval * 60000);
          }
          logs.push(`   >>> RESCHEDULED for ${nextTime.toISOString()} 🔄`);

          await remindersCollection.updateOne(
            { id: reminder.id },
            { $set: { time: nextTime.toISOString(), sent: false, updatedAt: new Date() } }
          );
        } else {
          await remindersCollection.updateOne(
            { id: reminder.id },
            { $set: { sent: true, updatedAt: new Date() } }
          );
          logs.push(`   >>> MARKED DONE ✅`);
        }
      }
    }
    debugLogs = logs;
  } catch (err) {
    console.error('Process Reminders Error:', err);
    logs.push(`[Error] ${err.message}`);
    debugLogs = logs;
  }
}

function startBackgroundTasks() {
  // --- Scheduler (Runs every minute) ---
  cron.schedule('* * * * *', async () => {
    await processReminders();
  });

  // --- Self-Ping to Keep Server Alive (14 mins) ---
  setInterval(() => {
    const t = new Date();
    if (t.getHours() >= 9 && t.getHours() <= 23) { // Only wake during day if needed, or always
      // Render free tier sleeps regardless of internal intervals if no external requests.
      console.log('[System] Keep-alive tick');
    }
  }, 14 * 60 * 1000);
}

// --- Debug Trigger Endpoint ---
app.post('/debug-trigger-check', async (req, res) => {
  if (req.headers['x-admin-password'] !== process.env.ADMIN_PASSWORD) {
    return res.status(401).json({ error: 'Unauthorized' });
  }

  try {
    await processReminders(); // Updates global debugLogs
    res.json({ success: true, logs: debugLogs });
  } catch (err) {
    res.status(500).json({ error: 'Failed to trigger check', details: err.message });
  }
});

// --- Test Routes ---
app.post('/test-notification', async (req, res) => {
  if (req.headers['x-admin-password'] !== process.env.ADMIN_PASSWORD) {
    return res.status(401).json({ error: 'Unauthorized' });
  }

  try {
    const db = await getDatabase();
    const subsCollection = db.collection('subscriptions');
    const subs = await subsCollection.find({}).toArray();

    if (subs.length === 0) {
      return res.status(400).json({ error: 'No subscriptions found' });
    }

    const payload = JSON.stringify({
      title: 'Test Notification',
      body: 'If you see this, push works!',
      icon: '/icon-192x192.png'
    });

    let successCount = 0;
    let failCount = 0;

    await Promise.all(subs.map(sub =>
      webpush.sendNotification(sub, payload)
        .then(() => successCount++)
        .catch(err => {
          console.error('Test Push Error:', err);
          failCount++;
        })
    ));

    res.json({ success: true, sent: successCount, failed: failCount });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Date Captions - MongoDB
app.get('/date-captions/:date', async (req, res) => {
  try {
    const { date } = req.params;
    const db = await getDatabase();
    const collection = db.collection('date_captions');
    const doc = await collection.findOne({ date });
    res.json({ caption: doc ? doc.caption : '' });
  } catch (err) {
    console.error('Get caption error:', err);
    res.json({ caption: '' });
  }
});

// Save caption for a specific date
app.post('/date-captions/:date', async (req, res) => {
  if (req.headers['x-admin-password'] !== process.env.ADMIN_PASSWORD) {
    return res.status(401).json({ error: 'Unauthorized' });
  }

  try {
    const { date } = req.params;
    const { caption } = req.body;
    const db = await getDatabase();
    const collection = db.collection('date_captions');

    await collection.updateOne(
      { date },
      { $set: { date, caption, updatedAt: new Date() } },
      { upsert: true }
    );

    res.json({ success: true });
  } catch (error) {
    console.error('Save caption error:', error);
    res.status(500).json({ error: 'Failed to save caption' });
  }
});

// --- Relationship Dashboard Routes (MongoDB) ---

// Get Relationship Data (Anniversary + Custom Events)
app.get('/relationship/data', async (req, res) => {
  try {
    const db = await getDatabase();
    const collection = db.collection('relationship_data');

    // Fetch generic data doc (using a fixed ID 'main' for simplicity per user request)
    const data = await collection.findOne({ _id: 'main' });

    if (!data) {
      return res.json({
        anniversaryDate: '',
        events: []
      });
    }

    res.json({
      anniversaryDate: data.anniversaryDate || '',
      events: data.events || []
    });
  } catch (err) {
    console.error('Get Relationship Data Error:', err);
    res.status(500).json({ error: 'Failed to fetch data', details: err.message });
  }
});

// Update Anniversary Date
app.post('/relationship/anniversary', async (req, res) => {
  if (req.headers['x-admin-password'] !== process.env.ADMIN_PASSWORD) {
    return res.status(401).json({ error: 'Unauthorized' });
  }

  const { date } = req.body;

  try {
    const db = await getDatabase();
    const collection = db.collection('relationship_data');

    await collection.updateOne(
      { _id: 'main' },
      { $set: { anniversaryDate: date, updatedAt: new Date() } },
      { upsert: true }
    );

    res.json({ success: true, date });
  } catch (err) {
    console.error('Update Anniversary Error:', err);
    res.status(500).json({ error: 'Failed to update anniversary' });
  }
});

// Add/Update Custom Event
app.post('/relationship/events', async (req, res) => {
  if (req.headers['x-admin-password'] !== process.env.ADMIN_PASSWORD) {
    return res.status(401).json({ error: 'Unauthorized' });
  }

  const { event } = req.body; // Expecting { id, name, date, type }
  if (!event || !event.name || !event.date) {
    return res.status(400).json({ error: 'Invalid event data' });
  }

  // Generate ID if missing
  if (!event.id) event.id = Date.now().toString();

  try {
    const db = await getDatabase();
    const collection = db.collection('relationship_data');

    // We store events in an array. To update specific one, we'd need to pull/push or set specific index.
    // For simplicity in this "single doc" model:
    // 1. Get current
    const doc = await collection.findOne({ _id: 'main' });
    let events = doc ? (doc.events || []) : [];

    // 2. Check if exists (update) or new (add)
    const index = events.findIndex(e => e.id === event.id);
    if (index >= 0) {
      events[index] = event;
    } else {
      events.push(event);
    }

    // 3. Save back
    await collection.updateOne(
      { _id: 'main' },
      { $set: { events: events, updatedAt: new Date() } },
      { upsert: true }
    );

    res.json({ success: true, events });
  } catch (err) {
    console.error('Update Events Error:', err);
    res.status(500).json({ error: 'Failed to update events' });
  }
});

// Delete Event
app.delete('/relationship/events/:id', async (req, res) => {
  if (req.headers['x-admin-password'] !== process.env.ADMIN_PASSWORD) {
    return res.status(401).json({ error: 'Unauthorized' });
  }

  const { id } = req.params;

  try {
    const db = await getDatabase();
    const collection = db.collection('relationship_data');

    await collection.updateOne(
      { _id: 'main' },
      { $pull: { events: { id: id } } }
    );

    res.json({ success: true });
  } catch (err) {
    console.error('Delete Event Error:', err);
    res.status(500).json({ error: 'Failed to delete event' });
  }
});

// --- Shared Person Identity Helpers ---
const APP_PEOPLE = {
  terence: { id: 'terence', name: 'Terence' },
  partner: { id: 'partner', name: 'Jessy' }
};

function getAppUserId(req) {
  const id = String(req.headers['x-user-id'] || '').trim().toLowerCase();
  return APP_PEOPLE[id] ? id : null;
}

// Register Jessy's web-push subscription for chat notifications. Existing
// reminder subscriptions remain valid; they do not receive chat alerts unless
// explicitly linked to Jessy's identity here.
app.post('/chat/subscribe', async (req, res) => {
  if (req.headers['x-admin-password'] !== process.env.ADMIN_PASSWORD) {
    return res.status(401).json({ error: 'Unauthorized' });
  }
  if (getAppUserId(req) !== 'partner') {
    return res.status(403).json({ error: 'Select Jessy to enable chat alerts on this device' });
  }

  const { endpoint, keys } = req.body || {};
  if (typeof endpoint !== 'string' || !endpoint.startsWith('https://') ||
      !keys || typeof keys.p256dh !== 'string' || typeof keys.auth !== 'string') {
    return res.status(400).json({ error: 'A valid web-push subscription is required' });
  }

  try {
    const db = await getDatabase();
    await db.collection('subscriptions').updateOne(
      { endpoint },
      { $set: { endpoint, keys: { p256dh: keys.p256dh, auth: keys.auth },
                ownerId: 'partner', updatedAt: new Date() } },
      { upsert: true }
    );
    res.json({ success: true });
  } catch (error) {
    console.error('Chat subscription error:', error);
    res.status(500).json({ error: 'Could not enable chat alerts' });
  }
});

// The status endpoint checks whether this device was registered for Jessy's
// chat notifications. Do not expose subscription keys or other device records.
app.post('/chat/notification-status', async (req, res) => {
  if (req.headers['x-admin-password'] !== process.env.ADMIN_PASSWORD) {
    return res.status(401).json({ error: 'Unauthorized' });
  }
  if (getAppUserId(req) !== 'partner') {
    return res.status(403).json({ error: 'Select Jessy first' });
  }
  const endpoint = req.body && req.body.endpoint;
  if (typeof endpoint !== 'string' || !endpoint.startsWith('https://')) {
    return res.status(400).json({ error: 'Invalid push endpoint' });
  }
  try {
    const db = await getDatabase();
    const existing = await db.collection('subscriptions').findOne({
      endpoint, ownerId: 'partner'
    });
    res.json({ enabled: Boolean(existing) });
  } catch (error) {
    res.status(500).json({ error: 'Could not check notification status' });
  }
});

// Disable chat push for this device without affecting reminder notifications.
app.post('/chat/unsubscribe', async (req, res) => {
  if (req.headers['x-admin-password'] !== process.env.ADMIN_PASSWORD) {
    return res.status(401).json({ error: 'Unauthorized' });
  }
  if (getAppUserId(req) !== 'partner') {
    return res.status(403).json({ error: 'Select Jessy first' });
  }
  const endpoint = req.body && req.body.endpoint;
  if (typeof endpoint !== 'string' || !endpoint.startsWith('https://')) {
    return res.status(400).json({ error: 'Invalid push endpoint' });
  }
  try {
    const db = await getDatabase();
    await db.collection('subscriptions').updateOne(
      { endpoint, ownerId: 'partner' }, { $unset: { ownerId: '' } }
    );
    res.json({ success: true });
  } catch (error) {
    res.status(500).json({ error: 'Could not disable chat alerts' });
  }
});

// --- Chat Routes (MongoDB) ---

// Multipart is optional: existing text-only clients can keep sending JSON.
// Images use a separate Cloudinary folder so they never appear in Gallery albums.
const chatImageUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_CHAT_IMAGE_BYTES, files: 1 },
  fileFilter: (_req, file, cb) => {
    if (!CHAT_IMAGE_MIMES.includes(file.mimetype)) return cb(new Error('Unsupported image type'));
    cb(null, true);
  }
}).single('image');

function requireChatIdentity(req, res, next) {
  if (req.headers['x-admin-password'] !== process.env.ADMIN_PASSWORD) {
    return res.status(401).json({ error: 'Unauthorized' });
  }
  req.chatOwnerId = getAppUserId(req);
  if (!req.chatOwnerId) return res.status(400).json({ error: 'Choose Terence or Jessy first' });
  next();
}

function parseChatImage(req, res, next) {
  chatImageUpload(req, res, error => {
    if (error) {
      return res.status(error.code === 'LIMIT_FILE_SIZE' ? 413 : 400).json({
        error: error.code === 'LIMIT_FILE_SIZE' ? 'Photos must be 10 MB or smaller.' : error.message
      });
    }
    next();
  });
}

async function uploadChatImage(file) {
  return new Promise((resolve, reject) => {
    const stream = cloudinary.uploader.upload_stream({
      folder: chatImageFolder(),
      public_id: crypto.randomUUID(),
      resource_type: 'image',
      overwrite: false
    }, (error, result) => error ? reject(error) : resolve(result));
    stream.end(file.buffer);
  });
}

app.get('/chat/messages', async (req, res) => {
  if (req.headers['x-admin-password'] !== process.env.ADMIN_PASSWORD) {
    return res.status(401).json({ error: 'Unauthorized' });
  }

  try {
    const db = await getDatabase();
    const requestedLimit = Number.parseInt(req.query.limit, 10);
    const limit = Number.isFinite(requestedLimit) ? Math.min(Math.max(requestedLimit, 1), 500) : 200;
    const messages = await db.collection('chat_messages')
      .find({})
      .sort({ createdAt: -1 })
      .limit(limit)
      .toArray();

    messages.reverse();
    res.json(messages);
  } catch (err) {
    console.error('Get Chat Messages Error:', err);
    res.status(500).json({ error: 'Failed to fetch chat messages' });
  }
});

// Private Telegram commands. Preserve the existing Telegram outbound alert pipeline.
app.post('/telegram/chat-webhook', async (req, res) => {
  const secret = String(process.env.TELEGRAM_WEBHOOK_SECRET || '');
  const allowed = String(process.env.TELEGRAM_CHAT_ID || '');
  // Render PR previews inherit production secrets: never receive or send real shortcuts.
  if (process.env.IS_PULL_REQUEST === 'true' || process.env.TELEGRAM_SHORTCUTS_ENABLE !== 'true' || !secret || !allowed) return res.sendStatus(404);
  const supplied = Buffer.from(req.get('X-Telegram-Bot-Api-Secret-Token') || '');
  const expected = Buffer.from(secret);
  if (supplied.length !== expected.length || !crypto.timingSafeEqual(supplied, expected))
    return res.sendStatus(403);
  const incoming = req.body?.message;
  const updateId = req.body?.update_id;
  if (!Number.isSafeInteger(updateId) || !incoming ||
      !Number.isSafeInteger(incoming.date) || Math.abs(Date.now()/1000 - incoming.date) > 900 ||
      incoming.chat?.type !== 'private' ||
      String(incoming.from?.id) !== allowed || String(incoming.chat?.id) !== allowed ||
      typeof incoming.text !== 'string') return res.sendStatus(200);
  const command = incoming.text.trim().toLowerCase();
  try {
    const shortcuts = JSON.parse(process.env.TELEGRAM_CHAT_SHORTCUTS_JSON || '{}');
    if (!shortcuts || !Object.hasOwn(shortcuts, command) || !/^\/[a-z0-9_]+$/.test(command)) return res.sendStatus(200);
    const text = shortcuts[command];
    if (typeof text !== 'string' || !text.trim() || text.length > 4000) return res.sendStatus(200);
    const db = await getDatabase();
    const message = {
      _id: 'telegram-shortcut:' + allowed + ':' + updateId,
      id: crypto.randomUUID(),
      ownerId: 'terence',
      sender: APP_PEOPLE.terence.name,
      text,
      createdAt: new Date()
    };
    try {
      await db.collection('chat_messages').insertOne(message);
    } catch (error) {
      if (error.code === 11000) return res.sendStatus(200); // Telegram retry: no duplicate
      throw error;
    }
    try {
      await dispatchChatAlert(db, message);
    } catch {
      console.error('Telegram shortcut chat notification failed');
    }
    return res.json({ method: 'sendMessage', chat_id: incoming.chat.id, text: '✅ Sent' });
  } catch {
    console.error('Telegram shortcut processing failed');
    return res.sendStatus(500);
  }
});

app.post('/chat/messages', requireChatIdentity, parseChatImage, async (req, res) => {
  const ownerId = req.chatOwnerId;
  const text = String(req.body?.text || '').trim().slice(0, 4000);
  if (!text && !req.file) return res.status(400).json({ error: 'Message or photo is required' });
  const imageError = validateChatImage(req.file);
  if (imageError) return res.status(400).json({ error: imageError });

  let uploadedPublicId = null;
  let messageSaved = false;
  try {
    let image = null;
    if (req.file) {
      const result = await uploadChatImage(req.file);
      uploadedPublicId = result.public_id;
      image = {
        url: result.secure_url,
        publicId: result.public_id,
        width: result.width,
        height: result.height
      };
    }
    const db = await getDatabase();
    const message = {
      id: crypto.randomUUID(),
      ownerId,
      sender: APP_PEOPLE[ownerId].name,
      text,
      ...(image ? { image } : {}),
      createdAt: new Date()
    };

    await db.collection('chat_messages').insertOne(message);
    messageSaved = true;
    // Notifications are best-effort: a provider outage must never lose a chat.
    try {
      await dispatchChatAlert(db, message);
    } catch (notificationError) {
      console.error('Chat alert delivery failed:', notificationError.message);
    }
    res.status(201).json(message);
  } catch (err) {
    console.error('Create Chat Message Error:', err);
    // Failed DB writes should not leave unreferenced uploads behind.
    if (uploadedPublicId && !messageSaved) {
      await cloudinary.uploader.destroy(uploadedPublicId).catch(() => {});
    }
    res.status(500).json({ error: 'Failed to send chat message' });
  }
});

// Only the other participant can mark explicitly displayed messages as seen.
// This is never triggered by background polling on its own.
app.post('/chat/messages/seen', requireChatIdentity, async (req, res) => {
  const ids = validSeenIds(req.body?.ids);
  if (!ids) return res.status(400).json({ error: 'Valid message IDs are required' });
  try {
    const db = await getDatabase();
    const seenAt = new Date();
    const otherId = req.chatOwnerId === 'terence' ? 'partner' : 'terence';
    const result = await db.collection('chat_messages').updateMany(
      { id: { $in: ids }, ownerId: otherId, seenAt: null },
      { $set: { seenAt } }
    );
    res.json({ success: true, updated: result.modifiedCount, seenAt });
  } catch (error) {
    console.error('Mark chat messages seen error:', error);
    res.status(500).json({ error: 'Could not mark messages as seen' });
  }
});

// Each participant owns one reaction slot on each message; clearing one
// reaction never removes the other participant's reaction.
app.patch('/chat/messages/:id/reaction', requireChatIdentity, async (req, res) => {
  const emoji = req.body?.emoji;
  if (emoji !== null && !CHAT_REACTIONS.includes(emoji)) {
    return res.status(400).json({ error: 'Choose a supported reaction' });
  }
  try {
    const db = await getDatabase();
    const collection = db.collection('chat_messages');
    const field = `reactions.${req.chatOwnerId}`;
    const update = emoji === null ? { $unset: { [field]: '' } } : { $set: { [field]: emoji } };
    const result = await collection.updateOne({ id: req.params.id }, update);
    if (!result.matchedCount) return res.status(404).json({ error: 'Message not found' });
    const updated = await collection.findOne({ id: req.params.id }, { projection: { reactions: 1 } });
    res.json({ reactions: updated?.reactions || {} });
  } catch (error) {
    console.error('Chat reaction error:', error);
    res.status(500).json({ error: 'Could not update reaction' });
  }
});

app.delete('/chat/messages/:id', async (req, res) => {
  if (req.headers['x-admin-password'] !== process.env.ADMIN_PASSWORD) {
    return res.status(401).json({ error: 'Unauthorized' });
  }

  const ownerId = getAppUserId(req);
  if (!ownerId) return res.status(400).json({ error: 'Choose Terence or Jessy first' });

  try {
    const db = await getDatabase();
    const collection = db.collection('chat_messages');
    const message = await collection.findOne({ id: req.params.id, ownerId });
    if (!message) {
      return res.status(404).json({ error: 'Message not found or it belongs to the other person' });
    }
    const result = await collection.deleteOne({ id: req.params.id, ownerId });
    if (!result.deletedCount) {
      return res.status(404).json({ error: 'Message not found or it belongs to the other person' });
    }
    const imageId = message.image?.publicId;
    if (typeof imageId === 'string' &&
        (imageId.startsWith('sliderapp-chat/') || imageId.startsWith('sliderapp-preview-chat/'))) {
      // An image cleanup failure must not make the deleted chat message reappear.
      await cloudinary.uploader.destroy(imageId).catch(error => {
        console.warn('Could not remove deleted chat photo:', error.message);
      });
    }
    res.json({ success: true });
  } catch (err) {
    console.error('Delete Chat Message Error:', err);
    res.status(500).json({ error: 'Failed to delete chat message' });
  }
});

// --- Shared Schedule Routes (MongoDB) ---

app.get('/schedule', async (req, res) => {
  if (req.headers['x-admin-password'] !== process.env.ADMIN_PASSWORD) {
    return res.status(401).json({ error: 'Unauthorized' });
  }

  const start = String(req.query.start || '').trim();
  const end = String(req.query.end || '').trim();
  const query = {};

  if (start && !/^\d{4}-\d{2}-\d{2}$/.test(start)) {
    return res.status(400).json({ error: 'start must use YYYY-MM-DD format' });
  }
  if (end && !/^\d{4}-\d{2}-\d{2}$/.test(end)) {
    return res.status(400).json({ error: 'end must use YYYY-MM-DD format' });
  }
  if (start || end) {
    query.date = {};
    if (start) query.date.$gte = start;
    if (end) query.date.$lte = end;
  }

  try {
    const db = await getDatabase();
    const events = await db.collection('schedule_events')
      .find(query)
      .sort({ date: 1, allDay: -1, startTime: 1, createdAt: 1 })
      .toArray();
    res.json(events);
  } catch (err) {
    console.error('Get Schedule Error:', err);
    res.status(500).json({ error: 'Failed to fetch schedule' });
  }
});

function readSchedulePayload(body) {
  const title = String(body.title || '').trim().slice(0, 100);
  const date = String(body.date || '').trim();
  const allDay = Boolean(body.allDay);
  const startTime = allDay ? '' : String(body.startTime || '').trim();
  const endTime = allDay ? '' : String(body.endTime || '').trim();
  const status = body.status === 'available' ? 'available' : 'busy';
  const notes = String(body.notes || '').trim().slice(0, 500);

  if (!title || !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    return { error: 'Title and a valid date are required' };
  }
  if (!allDay) {
    if (!/^\d{2}:\d{2}$/.test(startTime) || !/^\d{2}:\d{2}$/.test(endTime)) {
      return { error: 'Start and end time are required' };
    }
    if (endTime <= startTime) {
      return { error: 'End time must be later than start time' };
    }
  }

  return { title, date, allDay, startTime, endTime, status, notes };
}

app.post('/schedule', async (req, res) => {
  if (req.headers['x-admin-password'] !== process.env.ADMIN_PASSWORD) {
    return res.status(401).json({ error: 'Unauthorized' });
  }

  const ownerId = getAppUserId(req);
  if (!ownerId) return res.status(400).json({ error: 'Choose Terence or Jessy first' });

  const payload = readSchedulePayload(req.body || {});
  if (payload.error) return res.status(400).json({ error: payload.error });

  try {
    const db = await getDatabase();
    const event = {
      id: crypto.randomUUID(),
      ownerId,
      ownerName: APP_PEOPLE[ownerId].name,
      ...payload,
      createdAt: new Date(),
      updatedAt: new Date()
    };

    await db.collection('schedule_events').insertOne(event);
    res.status(201).json(event);
  } catch (err) {
    console.error('Create Schedule Event Error:', err);
    res.status(500).json({ error: 'Failed to create schedule event' });
  }
});

app.patch('/schedule/:id', async (req, res) => {
  if (req.headers['x-admin-password'] !== process.env.ADMIN_PASSWORD) {
    return res.status(401).json({ error: 'Unauthorized' });
  }

  const ownerId = getAppUserId(req);
  if (!ownerId) return res.status(400).json({ error: 'Choose Terence or Jessy first' });

  const payload = readSchedulePayload(req.body || {});
  if (payload.error) return res.status(400).json({ error: payload.error });

  try {
    const db = await getDatabase();
    const result = await db.collection('schedule_events').updateOne(
      { id: req.params.id, ownerId },
      { $set: { ...payload, ownerName: APP_PEOPLE[ownerId].name, updatedAt: new Date() } }
    );

    if (!result.matchedCount) {
      return res.status(404).json({ error: 'Schedule item not found or it belongs to the other person' });
    }

    const updated = await db.collection('schedule_events').findOne({ id: req.params.id, ownerId });
    res.json(updated);
  } catch (err) {
    console.error('Update Schedule Event Error:', err);
    res.status(500).json({ error: 'Failed to update schedule event' });
  }
});

app.delete('/schedule/:id', async (req, res) => {
  if (req.headers['x-admin-password'] !== process.env.ADMIN_PASSWORD) {
    return res.status(401).json({ error: 'Unauthorized' });
  }

  const ownerId = getAppUserId(req);
  if (!ownerId) return res.status(400).json({ error: 'Choose Terence or Jessy first' });

  try {
    const db = await getDatabase();
    const result = await db.collection('schedule_events').deleteOne({ id: req.params.id, ownerId });
    if (!result.deletedCount) {
      return res.status(404).json({ error: 'Schedule item not found or it belongs to the other person' });
    }
    res.json({ success: true });
  } catch (err) {
    console.error('Delete Schedule Event Error:', err);
    res.status(500).json({ error: 'Failed to delete schedule event' });
  }
});

// --- Expenses Routes (MongoDB) ---

app.get('/expenses', async (req, res) => {
  if (req.headers['x-admin-password'] !== process.env.ADMIN_PASSWORD) {
    return res.status(401).json({ error: 'Unauthorized' });
  }

  const month = String(req.query.month || '').trim();
  if (month && !/^\d{4}-\d{2}$/.test(month)) {
    return res.status(400).json({ error: 'month must use YYYY-MM format' });
  }

  try {
    const db = await getDatabase();
    const query = month ? { month } : {};
    const entries = await db.collection('expense_entries')
      .find(query)
      .sort({ date: -1, createdAt: -1 })
      .toArray();
    res.json(entries);
  } catch (err) {
    console.error('Get Expenses Error:', err);
    res.status(500).json({ error: 'Failed to fetch expense entries' });
  }
});

app.post('/expenses', async (req, res) => {
  if (req.headers['x-admin-password'] !== process.env.ADMIN_PASSWORD) {
    return res.status(401).json({ error: 'Unauthorized' });
  }

  const type = req.body.type === 'deposit' ? 'deposit' : req.body.type === 'expense' ? 'expense' : '';
  const amount = Number(req.body.amount);
  const category = String(req.body.category || '').trim().slice(0, 60);
  const description = String(req.body.description || '').trim().slice(0, 240);
  const date = String(req.body.date || '').trim();

  if (!type || !Number.isFinite(amount) || amount <= 0 || !category || !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    return res.status(400).json({ error: 'Valid type, amount, category and date are required' });
  }

  try {
    const db = await getDatabase();
    const entry = {
      id: crypto.randomUUID(),
      type,
      amount: Math.round(amount * 100) / 100,
      category,
      description,
      date,
      month: date.slice(0, 7),
      createdAt: new Date(),
      updatedAt: new Date()
    };

    await db.collection('expense_entries').insertOne(entry);
    res.status(201).json(entry);
  } catch (err) {
    console.error('Create Expense Error:', err);
    res.status(500).json({ error: 'Failed to create expense entry' });
  }
});

app.patch('/expenses/:id', async (req, res) => {
  if (req.headers['x-admin-password'] !== process.env.ADMIN_PASSWORD) {
    return res.status(401).json({ error: 'Unauthorized' });
  }

  const type = req.body.type === 'deposit' ? 'deposit' : req.body.type === 'expense' ? 'expense' : '';
  const amount = Number(req.body.amount);
  const category = String(req.body.category || '').trim().slice(0, 60);
  const description = String(req.body.description || '').trim().slice(0, 240);
  const date = String(req.body.date || '').trim();

  if (!type || !Number.isFinite(amount) || amount <= 0 || !category || !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    return res.status(400).json({ error: 'Valid type, amount, category and date are required' });
  }

  try {
    const db = await getDatabase();
    await db.collection('expense_entries').updateOne(
      { id: req.params.id },
      { $set: {
        type,
        amount: Math.round(amount * 100) / 100,
        category,
        description,
        date,
        month: date.slice(0, 7),
        updatedAt: new Date()
      } }
    );
    const updated = await db.collection('expense_entries').findOne({ id: req.params.id });
    if (!updated) return res.status(404).json({ error: 'Entry not found' });
    res.json(updated);
  } catch (err) {
    console.error('Update Expense Error:', err);
    res.status(500).json({ error: 'Failed to update expense entry' });
  }
});

app.delete('/expenses/:id', async (req, res) => {
  if (req.headers['x-admin-password'] !== process.env.ADMIN_PASSWORD) {
    return res.status(401).json({ error: 'Unauthorized' });
  }

  try {
    const db = await getDatabase();
    const result = await db.collection('expense_entries').deleteOne({ id: req.params.id });
    if (!result.deletedCount) return res.status(404).json({ error: 'Entry not found' });
    res.json({ success: true });
  } catch (err) {
    console.error('Delete Expense Error:', err);
    res.status(500).json({ error: 'Failed to delete expense entry' });
  }
});

// --- Notes Routes (MongoDB) ---

// Get All Notes
app.get('/notes', async (req, res) => {
  if (req.headers['x-admin-password'] !== process.env.ADMIN_PASSWORD) {
    return res.status(401).json({ error: 'Unauthorized' });
  }

  try {
    const db = await getDatabase();
    const notes = await db.collection('notes').find({}).toArray();
    // Sort by most recently updated
    notes.sort((a, b) => new Date(b.updatedAt || b.createdAt) - new Date(a.updatedAt || a.createdAt));
    res.json(notes);
  } catch (err) {
    console.error('Get Notes Error:', err);
    res.status(500).json({ error: 'Failed to fetch notes' });
  }
});

// Create Note
app.post('/notes', async (req, res) => {
  if (req.headers['x-admin-password'] !== process.env.ADMIN_PASSWORD) {
    return res.status(401).json({ error: 'Unauthorized' });
  }

  const { title, content, folder } = req.body;

  try {
    const db = await getDatabase();
    const newNote = {
      id: Date.now().toString(),
      title: title || '',
      content: content || '',
      folder: folder || 'General',
      createdAt: new Date(),
      updatedAt: new Date()
    };

    await db.collection('notes').insertOne(newNote);
    res.json(newNote);
  } catch (err) {
    console.error('Create Note Error:', err);
    res.status(500).json({ error: 'Failed to create note' });
  }
});

// Update Note
app.patch('/notes/:id', async (req, res) => {
  if (req.headers['x-admin-password'] !== process.env.ADMIN_PASSWORD) {
    return res.status(401).json({ error: 'Unauthorized' });
  }

  const { id } = req.params;
  const { title, content, folder } = req.body;

  try {
    const db = await getDatabase();
    const updateFields = { updatedAt: new Date() };
    if (title !== undefined) updateFields.title = title;
    if (content !== undefined) updateFields.content = content;
    if (folder !== undefined) updateFields.folder = folder;

    await db.collection('notes').updateOne(
      { id },
      { $set: updateFields }
    );

    const updatedNote = await db.collection('notes').findOne({ id });
    res.json(updatedNote);
  } catch (err) {
    console.error('Update Note Error:', err);
    res.status(500).json({ error: 'Failed to update note' });
  }
});

// Delete Note
app.delete('/notes/:id', async (req, res) => {
  if (req.headers['x-admin-password'] !== process.env.ADMIN_PASSWORD) {
    return res.status(401).json({ error: 'Unauthorized' });
  }

  const { id } = req.params;

  try {
    const db = await getDatabase();
    await db.collection('notes').deleteOne({ id });
    res.json({ success: true });
  } catch (err) {
    console.error('Delete Note Error:', err);
    res.status(500).json({ error: 'Failed to delete note' });
  }
});

async function registerTelegramShortcutWebhook() {
  if (process.env.IS_PULL_REQUEST === 'true' || process.env.TELEGRAM_SHORTCUTS_ENABLE !== 'true') return;
  const token = process.env.TELEGRAM_BOT_TOKEN;
  const secret = process.env.TELEGRAM_WEBHOOK_SECRET;
  const url = 'https://sliderapp.onrender.com/telegram/chat-webhook';
  if (!token || !secret || !process.env.TELEGRAM_CHAT_ID) return;
  try {
    const api = async (method, body) => {
      const response = await fetch('https://api.telegram.org/bot' + token + '/' + method, {
        method: 'POST', headers: {'Content-Type':'application/json'},
        body: JSON.stringify(body), signal: AbortSignal.timeout(15000)
      });
      const result = await response.json();
      if (!response.ok || !result.ok) throw Error('Telegram API rejected request');
      return result.result;
    };
    for (let attempt = 0; attempt < 4; attempt++) {
      try {
        const current = await api('getWebhookInfo', {});
        if (current.url && current.url !== url) {
          console.warn('Telegram shortcuts: existing different webhook preserved');
          return;
        }
        await api('setWebhook', {url, secret_token: secret, allowed_updates:['message'], drop_pending_updates:false});
        const verified = await api('getWebhookInfo', {});
        if (verified.url !== url) throw Error('Webhook verification failed');
        console.info('Telegram shortcuts webhook registered and verified');
        return;
      } catch (error) {
        if (attempt === 3) throw error;
        await new Promise(resolve => setTimeout(resolve, 2000 * (attempt + 1)));
      }
    }
  } catch {
    console.error('Telegram shortcuts webhook registration failed');
  }
}

if (require.main === module) {
  startBackgroundTasks();
  app.listen(port, () => {
    console.log(`Backend Server running on port ${port}`);
    void registerTelegramShortcutWebhook();
  });
}

module.exports = app;
