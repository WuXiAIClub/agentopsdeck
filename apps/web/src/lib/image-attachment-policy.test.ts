import test from 'node:test';
import assert from 'node:assert/strict';
import { computeThumbnailDimensions, validateImageAttachment } from './image-attachment-policy.js';

test('image-attachment-policy validates MIME/size and scales thumbnails (IMG-03..14)', () => {
  assert.equal(validateImageAttachment({ mimeType: 'image/png', sizeBytes: 1024 }).ok, true);
  assert.equal(validateImageAttachment({ mimeType: 'image/svg+xml', sizeBytes: 1024 }).ok, false);
  assert.deepEqual(computeThumbnailDimensions(3200, 1600, 1600), { width: 1600, height: 800 });
});
