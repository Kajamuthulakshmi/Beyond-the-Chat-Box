import readline from 'node:readline';
import { pathToFileURL } from 'node:url';
import bcrypt from 'bcryptjs';
import mongoose from 'mongoose';
import { connectDB, disconnectDB } from '../config/db.js';
import { env } from '../config/env.js';
import { User } from '../models/index.js';

export const BCRYPT_COST = 12;

export function assertCreateUserSafe(
  dbName,
  nodeEnv = process.env.NODE_ENV || env.NODE_ENV,
  { force = false, allowTestDb = false } = {}
) {
  if (force) return;
  if (String(nodeEnv).toLowerCase() === 'production') {
    throw new Error(
      'Safety guard: refusing create:coordinator when NODE_ENV=production unless --force is passed.'
    );
  }
  const cleanDb = String(dbName || '').trim();
  if (cleanDb === 'placementpilot') return;
  if (allowTestDb && cleanDb.endsWith('_test')) return;
  throw new Error(
    `Safety guard: refusing create:coordinator on non-dev database "${cleanDb}". Use placementpilot or pass --force.`
  );
}

function promptVisible(question) {
  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout
  });
  return new Promise((resolve) => {
    rl.question(question, (answer) => {
      rl.close();
      resolve(answer.trim());
    });
  });
}

function promptHiddenPassword(question) {
  return new Promise((resolve) => {
    process.stdout.write(question);
    const stdin = process.stdin;
    const isRawSupported = Boolean(stdin.isTTY && typeof stdin.setRawMode === 'function');
    let password = '';

    if (!isRawSupported) {
      const rl = readline.createInterface({ input: stdin, output: process.stdout, terminal: false });
      rl.once('line', (line) => {
        rl.close();
        process.stdout.write('\n');
        resolve(line);
      });
      return;
    }

    stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding('utf8');

    const onData = (ch) => {
      if (ch === '\r' || ch === '\n' || ch === '\u0004') {
        stdin.setRawMode(false);
        stdin.pause();
        stdin.removeListener('data', onData);
        process.stdout.write('\n');
        resolve(password);
      } else if (ch === '\u0003') {
        stdin.setRawMode(false);
        process.stdout.write('\n');
        process.exit(1);
      } else if (ch === '\u007f' || ch === '\b') {
        password = password.slice(0, -1);
      } else {
        password += ch;
      }
    };

    stdin.on('data', onData);
  });
}

export async function createCoordinatorUser({ name, email, password, role = 'coordinator' }) {
  const cleanName = String(name || '').trim();
  const cleanEmail = String(email || '').trim().toLowerCase();
  const cleanPassword = String(password || '');
  const cleanRole = role === 'viewer' ? 'viewer' : 'coordinator';

  if (!cleanName) throw new Error('Name is required.');
  if (!cleanEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) {
    throw new Error('Valid email is required.');
  }
  if (cleanPassword.length < 10) {
    throw new Error('Password must be at least 10 characters long.');
  }

  const passwordHash = await bcrypt.hash(cleanPassword, BCRYPT_COST);

  const user = await User.findOneAndUpdate(
    { email: cleanEmail },
    {
      $set: {
        name: cleanName,
        email: cleanEmail,
        passwordHash,
        role: cleanRole,
        isActive: true
      }
    },
    { upsert: true, new: true }
  );

  return {
    id: String(user._id),
    name: user.name,
    email: user.email,
    role: user.role
  };
}

const isDirectRun =
  process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isDirectRun) {
  (async () => {
    const args = process.argv.slice(2);
    const force = args.includes('--force');
    const role = args.includes('--viewer') ? 'viewer' : 'coordinator';

    try {
      assertCreateUserSafe(env.MONGODB_DB_NAME, process.env.NODE_ENV || env.NODE_ENV, { force });

      const name = await promptVisible('Full name: ');
      const email = await promptVisible('Email: ');
      const password = await promptHiddenPassword('Password (hidden, min 10 chars): ');

      await connectDB(env.MONGODB_URI, { dbName: env.MONGODB_DB_NAME });
      const created = await createCoordinatorUser({ name, email, password, role });

      console.log(
        `User saved successfully: id=${created.id}, name="${created.name}", email=${created.email}, role=${created.role}, db=${mongoose.connection.name}`
      );
      await disconnectDB();
      process.exit(0);
    } catch (err) {
      console.error(`create:coordinator failed: ${err.message}`);
      try {
        if (mongoose.connection.readyState === 1) await disconnectDB();
      } catch {
        // ignore cleanup error
      }
      process.exit(1);
    }
  })();
}
