import amqp, { type ChannelModel, type ConfirmChannel } from 'amqplib';
import { config } from '../config/env.js';
import { logger } from '../lib/logger.js';

/**
 * The message the API sends to the Python worker.
 * `version` lets us change the shape later without breaking older workers.
 */
export interface IngestJob {
  version: 1;
  documentId: string;
  workspaceId: string;
  storageKey: string;
  /** The ID of the request that queued the job, so the worker's log lines can be matched to the API's. */
  requestId?: string;
}

let connection: ChannelModel | undefined;
let channelPromise: Promise<ConfirmChannel> | undefined;

/**
 * Opens the connection on first use and reuses it after that.
 * If RabbitMQ drops the connection, we forget it, so the next publish reconnects.
 */
function getChannel(): Promise<ConfirmChannel> {
  channelPromise ??= (async () => {
    connection = await amqp.connect(config.queue.url);
    const reset = () => {
      connection = undefined;
      channelPromise = undefined;
    };
    connection.on('close', reset);
    connection.on('error', (err) => logger.warn({ err }, 'RabbitMQ connection error'));

    // A confirm channel: RabbitMQ tells us when it has safely stored each message.
    const channel = await connection.createConfirmChannel();
    channel.on('error', (err) => logger.warn({ err }, 'RabbitMQ channel error'));
    channel.on('close', reset);

    // Durable queue: it survives a RabbitMQ restart. The worker declares the
    // same queue with the same settings; declaring twice is safe.
    await channel.assertQueue(config.queue.ingestQueue, { durable: true });
    return channel;
  })().catch((err: unknown) => {
    channelPromise = undefined;
    throw err;
  });
  return channelPromise;
}

/**
 * Sends one job and waits until RabbitMQ confirms it is stored.
 * Without the confirm, a message could be lost if RabbitMQ crashed right
 * after we "sent" it, and the document would wait forever.
 */
export async function publishIngestJob(job: IngestJob, extraHeaders: Record<string, string> = {}): Promise<void> {
  const channel = await getChannel();
  channel.sendToQueue(config.queue.ingestQueue, Buffer.from(JSON.stringify(job)), {
    persistent: true, // written to disk, survives a restart
    contentType: 'application/json',
    messageId: job.documentId,
    headers: { attempt: 1, ...extraHeaders },
  });
  await channel.waitForConfirms();
}

export async function closeQueue(): Promise<void> {
  const current = connection;
  connection = undefined;
  channelPromise = undefined;
  await current?.close().catch(() => {});
}
