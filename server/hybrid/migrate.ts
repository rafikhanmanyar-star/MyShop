import type {Pool} from 'pg';
import {install} from './store.js';
import {queues,revision2} from './queue.js';
import {capture} from './capture.js';

// Owner-side entry point, independent from start-up and public schema history.
// Always upgrade both queue metadata and capture in the same owner transaction.
export async function migrateFoundation(owner:Pool,side:'shop'|'host'){
  await install(owner,side,side==='shop'?[queues,revision2,capture]:[queues,revision2]);
}
