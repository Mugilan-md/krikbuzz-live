import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
// Explicit path to monorepo root .env relative to /server/src/test
dotenv.config({ path: path.resolve(__dirname, '../../../.env') });
