// Where Hub keeps your data (WhatsApp login, inbox, settings, finance, phone sessions).
// HUB_DIR in .env; default ~/.hub. A relative path is relative to the repo (e.g. HUB_DIR=./.data),
// in which case make sure it's in .gitignore: it holds secrets.
import os from 'node:os';
import path from 'node:path';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const raw = process.env.HUB_DIR || path.join(os.homedir(), '.hub');
export const HUB_DIR = path.resolve(ROOT, raw.replace(/^~(?=$|\/)/, os.homedir()));
export const hubPath = (...p) => path.join(HUB_DIR, ...p);
