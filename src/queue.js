// Queue manager: starts queued jobs up to the concurrency limit, one worker loop.
import { startJob } from './downloader.js';

export function createQueue(ctx) {
  let running = 0;
  let pumping = false;

  function activeDownloads() {
    return ctx.all().filter((d) => d.status === 'downloading');
  }

  async function pump() {
    if (pumping) return;
    pumping = true;
    try {
      while (true) {
        const live = activeDownloads();
        if (live.length >= ctx.maxConcurrent) return;
        const next = ctx
          .all()
          .filter((d) => d.status === 'queued')
          .sort((a, b) => a.createdAt - b.createdAt)[0];
        if (!next) return;
        // mark immediately so the loop can't hand the same job out twice
        next.status = 'downloading';
        ctx.persist(next);
        running++;
        startJob(next, ctx)
          .catch((e) => {
            next.status = 'error';
            next.error = e.message;
            ctx.persist(next);
          })
          .finally(() => {
            running--;
            ctx.emit?.(next);
            pump();
          });
      }
    } finally {
      pumping = false;
    }
  }

  return { pump, get running() { return running; } };
}
