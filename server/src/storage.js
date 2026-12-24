'use strict';
const fs = require('node:fs/promises');
const path = require('node:path');
const { HttpError } = require('./util');

/** Photos go to Vercel Blob when a store is connected, otherwise to a folder served at /media. */
function createStorage(cfg, blob = null) {
  const put = blob || ((...a) => require('@vercel/blob').put(...a));
  return {
    async save(name, data) {
      if (cfg.blobStorage) {
        const r = await put(`media/${name}`, data, { access: 'public', contentType: 'image/jpeg', cacheControlMaxAge: 31536000 });
        return r.url;
      }
      if (cfg.serverless) throw new HttpError(503, 'फोटो स्टोरेज नहीं जुड़ा है। Vercel में Blob store जोड़ें।');
      await fs.mkdir(cfg.uploadDir, { recursive: true });
      await fs.writeFile(path.join(cfg.uploadDir, name), data);
      return `${cfg.publicUrl}/media/${name}`;
    },
  };
}
module.exports = { createStorage };
