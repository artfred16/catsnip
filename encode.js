"use strict";

/*
 * Snip — picture encoder (a worker of the editor page; see canvasToBlob in editor.js).
 * Turns one bitmap into a PNG or JPEG Blob. In a worker the encoding starts at once; on the page
 * Chrome puts it off until the page is idle.
 */
onmessage = async ({ data: { bmp, mime, quality } }) => {
  let blob = null;
  try {
    const canvas = new OffscreenCanvas(bmp.width, bmp.height);
    canvas.getContext("bitmaprenderer").transferFromImageBitmap(bmp);   // takes the pixels over, no copy
    blob = await canvas.convertToBlob({ type: mime, quality });
  } catch { /* null: the page encodes it itself */ }
  postMessage(blob);
};
