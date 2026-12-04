/* Everyday Tools — local media processing. Uploaded files never leave this browser. */
(function () {
  'use strict';

  var MT = window.MT || (window.MT = { tools: [] });
  MT.addTool = function (fn) { MT.tools.push(fn); };

  var MAX_IMAGE_BYTES = 30 * 1024 * 1024;
  var MAX_VIDEO_BYTES = 250 * 1024 * 1024;
  var MAX_VIDEO_SECONDS = 10 * 60;
  var MAX_FILE_COUNT = 60;
  // A decoded image and a canvas both live in memory as raw pixels, so these
  // caps are about keeping the tab alive on ordinary hardware, not about what
  // the browser can theoretically allocate.
  var MAX_IMAGE_EDGE = 14000;
  var MAX_IMAGE_PIXELS = 64e6;
  var MAX_CANVAS_EDGE = 8192;
  var MAX_CANVAS_PIXELS = 40e6;
  var IMAGE_TYPES = ['image/jpeg', 'image/png', 'image/webp'];
  var VIDEO_TYPES = ['video/mp4', 'video/webm', 'video/quicktime', 'video/x-matroska', 'video/ogg', 'video/x-m4v'];
  var PAPER = { a4: [595.28, 841.89], letter: [612, 792], legal: [612, 1008] };
  var MARKER_NAMES = {
    0xE0: 'APP0 JFIF', 0xE1: 'APP1', 0xE2: 'APP2', 0xE3: 'APP3', 0xE4: 'APP4', 0xE5: 'APP5',
    0xE6: 'APP6', 0xE7: 'APP7', 0xE8: 'APP8', 0xE9: 'APP9', 0xEA: 'APP10', 0xEB: 'APP11',
    0xEC: 'APP12', 0xED: 'APP13', 0xEE: 'APP14', 0xEF: 'APP15', 0xFE: 'COM comment'
  };
  var TAG_NAMES = {
    0x010F: 'Camera make', 0x0110: 'Camera model', 0x0112: 'Orientation', 0x011A: 'X resolution',
    0x011B: 'Y resolution', 0x0128: 'Resolution unit', 0x0131: 'Software', 0x0132: 'Last modified',
    0x829A: 'Exposure time', 0x829D: 'Aperture', 0x8827: 'ISO', 0x9003: 'Taken', 0x9004: 'Digitised',
    0x920A: 'Focal length', 0x9286: 'User comment', 0xA002: 'Pixel width', 0xA003: 'Pixel height',
    0x8825: 'GPS block'
  };
  var uidCounter = 0;

  function el(tag, props, children) {
    var node = document.createElement(tag);
    var settings = props || {};
    Object.keys(settings).forEach(function (key) {
      var value = settings[key];
      if (key === 'text') { node.textContent = value; }
      else if (value !== null && value !== undefined && value !== false) { node.setAttribute(key, value === true ? '' : value); }
    });
    (children || []).forEach(function (child) { if (child) { node.appendChild(child); } });
    return node;
  }

  function fmtBytes(value) {
    if (!value && value !== 0) { return '—'; }
    if (value < 1024) { return value + ' B'; }
    if (value < 1024 * 1024) { return (value / 1024).toFixed(1) + ' KB'; }
    return (value / 1024 / 1024).toFixed(2) + ' MB';
  }

  // Download names must never be able to express a path. Browsers strip
  // directories from the download attribute, but a central sanitiser also
  // keeps control characters and reserved names out of saved files.
  function safeFileName(name) {
    var cleaned = String(name || 'download')
      .replace(/[\u0000-\u001f\u007f]/g, '')
      .replace(/[\\/:*?"<>|]+/g, '-')
      .replace(/\s+/g, ' ')
      .trim()
      .replace(/^\.+/, '');
    return cleaned.slice(0, 120) || 'download';
  }

  function saveBlob(blob, name) {
    var url = URL.createObjectURL(blob);
    var link = el('a', { href: url, download: safeFileName(name) });
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(function () { URL.revokeObjectURL(url); }, 1000);
  }

  function say(node, message, isError) {
    if (!node) { return; }
    if (!node.hasAttribute('aria-live')) {
      node.setAttribute('aria-live', 'polite');
      node.setAttribute('role', 'status');
    }
    node.textContent = message;
    node.classList.toggle('media-warning', Boolean(isError));
  }

  function toBlob(canvas, type, quality) {
    return new Promise(function (resolve, reject) {
      canvas.toBlob(function (blob) {
        if (blob) { resolve(blob); } else { reject(new Error('This browser could not encode ' + type + '.')); }
      }, type, quality);
    });
  }

  // Content sniffing. The browser decoder is still the real gate, but refusing
  // a file whose first bytes are not a JPEG, PNG or WebP signature stops
  // mislabelled content before it reaches any processing code.
  function imageSignature(bytes) {
    if (bytes.length >= 3 && bytes[0] === 0xFF && bytes[1] === 0xD8 && bytes[2] === 0xFF) { return 'jpeg'; }
    if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4E && bytes[3] === 0x47 &&
        bytes[4] === 0x0D && bytes[5] === 0x0A && bytes[6] === 0x1A && bytes[7] === 0x0A) { return 'png'; }
    if (bytes.length >= 12 &&
        String.fromCharCode(bytes[0], bytes[1], bytes[2], bytes[3]) === 'RIFF' &&
        String.fromCharCode(bytes[8], bytes[9], bytes[10], bytes[11]) === 'WEBP') { return 'webp'; }
    return '';
  }

  function loadImage(file) {
    return new Promise(function (resolve, reject) {
      var reader = new FileReader();
      reader.onerror = function () { reject(new Error('“' + file.name + '” could not be read.')); };
      reader.onload = function () {
        var bytes = new Uint8Array(reader.result || []);
        if (!imageSignature(bytes)) {
          reject(new Error('“' + file.name + '” does not contain a JPEG, PNG or WebP signature, so it was refused.'));
          return;
        }
        var url = URL.createObjectURL(file);
        var img = new Image();
        img.onload = function () {
          URL.revokeObjectURL(url);
          var width = img.naturalWidth;
          var height = img.naturalHeight;
          if (!width || !height) { reject(new Error('“' + file.name + '” decoded to an empty image.')); return; }
          if (width > MAX_IMAGE_EDGE || height > MAX_IMAGE_EDGE || width * height > MAX_IMAGE_PIXELS) {
            reject(new Error('“' + file.name + '” is ' + width + ' × ' + height + ' (' + (width * height / 1e6).toFixed(1) +
              ' MP). This browser tool accepts up to ' + (MAX_IMAGE_PIXELS / 1e6) + ' MP and ' + MAX_IMAGE_EDGE + ' px per side; resize the file first.'));
            return;
          }
          resolve(img);
        };
        img.onerror = function () { URL.revokeObjectURL(url); reject(new Error('“' + file.name + '” could not be decoded as an image.')); };
        img.src = url;
      };
      reader.readAsArrayBuffer(file.slice(0, 16));
    });
  }

  function canvasFits(width, height) {
    var w = Math.round(Number(width));
    var h = Math.round(Number(height));
    return w >= 1 && h >= 1 && w <= MAX_CANVAS_EDGE && h <= MAX_CANVAS_EDGE && w * h <= MAX_CANVAS_PIXELS;
  }

  function checkImages(files, multiple) {
    var list = Array.prototype.slice.call(files || []);
    if (!list.length) { throw new Error('Choose at least one image.'); }
    if (!multiple) { list = [list[0]]; }
    if (list.length > MAX_FILE_COUNT) { throw new Error('Add at most ' + MAX_FILE_COUNT + ' images at once, so the browser does not run out of memory.'); }
    list.forEach(function (file) {
      var name = String(file.name || '').toLowerCase();
      // Some browsers and operating systems report an empty MIME type for a
      // perfectly valid image. The extension is only a fallback: every file is
      // still decoded by the browser before any processing happens.
      var knownType = IMAGE_TYPES.indexOf(file.type) !== -1;
      var knownExtension = !file.type && /\.(jpe?g|png|webp)$/.test(name);
      if (!knownType && !knownExtension) { throw new Error('“' + file.name + '” is not a JPG, PNG or WebP image.'); }
      if (!file.size) { throw new Error('“' + file.name + '” is empty.'); }
      if (file.size > MAX_IMAGE_BYTES) { throw new Error('“' + file.name + '” is larger than the 30 MB limit for local processing.'); }
    });
    return list;
  }

  function checkVideo(file) {
    if (!file) { throw new Error('Choose a video first.'); }
    var type = String(file.type || '');
    var name = String(file.name || '').toLowerCase();
    if (type && VIDEO_TYPES.indexOf(type) === -1 && !/\.(mp4|webm|mov|mkv|ogv|m4v)$/.test(name)) {
      throw new Error('“' + file.name + '” does not look like a supported video file.');
    }
    if (!file.size) { throw new Error('“' + file.name + '” is empty.'); }
    if (file.size > MAX_VIDEO_BYTES) { throw new Error('“' + file.name + '” is larger than the 250 MB local limit.'); }
    return file;
  }

  function field(labelText, control, hint) {
    var wrap = el('div', { 'class': 'field' });
    var id = control.getAttribute('id');
    if (labelText) { wrap.appendChild(el('label', { for: id || null, text: labelText })); }
    wrap.appendChild(control);
    if (hint) { wrap.appendChild(el('p', { 'class': 'media-note', text: hint })); }
    return wrap;
  }

  function select(id, entries, value) {
    var node = el('select', { id: id });
    entries.forEach(function (entry) { node.appendChild(el('option', { value: entry[0], text: entry[1] })); });
    if (value) { node.value = value; }
    return node;
  }

  function numberInput(id, value, min, max, step) {
    return el('input', { id: id, type: 'number', value: value, min: min, max: max, step: step || 1, inputmode: 'numeric' });
  }

  function colorInput(id, value) {
    return el('input', { id: id, type: 'color', value: value });
  }

  function sliderPair(labelText, min, max, step, value, onChange) {
    uidCounter += 1;
    var id = 'media-slider-' + uidCounter;
    var range = el('input', { type: 'range', id: id + '-range', min: min, max: max, step: step, value: value, 'aria-label': labelText });
    var number = el('input', { type: 'number', id: id, min: min, max: max, step: step, value: value });
    var output = el('output', { 'class': 'media-value', for: id + '-range ' + id, text: String(value) });
    var wrap = el('div', { 'class': 'field' });
    wrap.appendChild(el('div', { 'class': 'media-slider-head' }, [el('label', { for: id, text: labelText }), output]));
    wrap.appendChild(el('div', { 'class': 'media-pair' }, [range, number]));

    function update(raw, source) {
      var next = Number(raw);
      if (!isFinite(next)) { return; }
      next = Math.min(Number(max), Math.max(Number(min), next));
      if (source !== 'range') { range.value = next; }
      if (source !== 'number') { number.value = next; }
      output.textContent = String(next);
      if (onChange) { onChange(next); }
    }
    range.addEventListener('input', function () { update(range.value, 'range'); });
    number.addEventListener('input', function () { update(number.value, 'number'); });
    wrap.getValue = function () { return Number(number.value) || Number(value); };
    wrap.setValue = function (next) { update(next, 'both'); };
    return wrap;
  }

  function drop(section, id, options) {
    var settings = options || {};
    var input = el('input', { id: id, type: 'file', accept: settings.accept || 'image/jpeg,image/png,image/webp' });
    if (settings.multiple) { input.setAttribute('multiple', ''); }
    var zone = el('label', { 'class': 'media-drop', for: id }, [
      el('strong', { text: settings.label || 'Choose a file' }),
      el('span', { text: settings.hint || (settings.multiple ? 'Choose files or drop them here' : 'Choose a file or drop it here') }),
      input
    ]);
    ['dragenter', 'dragover'].forEach(function (type) {
      zone.addEventListener(type, function (event) { event.preventDefault(); zone.classList.add('is-dragging'); });
    });
    ['dragleave', 'drop'].forEach(function (type) {
      zone.addEventListener(type, function (event) {
        event.preventDefault();
        zone.classList.remove('is-dragging');
        if (type === 'drop' && event.dataTransfer) { settings.onFiles(event.dataTransfer.files); }
      });
    });
    input.addEventListener('change', function () { settings.onFiles(input.files); input.value = ''; });
    section.appendChild(zone);
    return input;
  }

  function toolView(id, title, description) {
    var section = el('section', {
      'class': 'view tool-view media-tool',
      id: id,
      'data-view': id,
      'aria-labelledby': id + '-title',
      hidden: ''
    });
    section.appendChild(el('p', { 'class': 'back' }, [el('a', { href: '#home', text: '← All tools' })]));
    section.appendChild(el('p', { 'class': 'eyebrow', text: 'Images & Documents' }));
    section.appendChild(el('h1', { id: id + '-title', text: title }));
    section.appendChild(el('p', { 'class': 'tool-desc', text: description }));
    return section;
  }

  function resultBox(section) {
    var box = el('div', { 'class': 'media-result', hidden: '', 'aria-live': 'polite' });
    section.appendChild(box);
    return box;
  }

  function offer(box, items) {
    box.hidden = false;
    box.replaceChildren(el('p', { 'class': 'eyebrow', text: 'Export ready' }));
    items.forEach(function (item) {
      var row = el('div', { 'class': 'media-offer' });
      row.appendChild(el('strong', { text: item.label || item.name }));
      if (item.detail) { row.appendChild(el('p', { 'class': 'media-note', text: item.detail })); }
      if (item.preview) { row.appendChild(item.preview); }
      var button = el('button', { type: 'button', text: 'Download ' + item.name });
      button.addEventListener('click', function () { saveBlob(item.blob, item.name); });
      row.appendChild(button);
      box.appendChild(row);
    });
  }

  function facts(rows) {
    var list = el('ul', { 'class': 'media-facts' });
    rows.forEach(function (row) {
      list.appendChild(el('li', {}, [el('b', { text: row[0] }), el('span', { text: row[1] })]));
    });
    return list;
  }

  function toCanvas(img, width, height, background) {
    var canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(width || img.naturalWidth));
    canvas.height = Math.max(1, Math.round(height || img.naturalHeight));
    var context = canvas.getContext('2d');
    if (background) { context.fillStyle = background; context.fillRect(0, 0, canvas.width, canvas.height); }
    context.drawImage(img, 0, 0, canvas.width, canvas.height);
    return canvas;
  }

  function drawCoverOrContain(canvas, img, mode, background) {
    var context = canvas.getContext('2d');
    if (background) { context.fillStyle = background; context.fillRect(0, 0, canvas.width, canvas.height); }
    if (mode === 'stretch') { context.drawImage(img, 0, 0, canvas.width, canvas.height); return canvas; }
    var cover = mode === 'crop';
    var scale = cover
      ? Math.max(canvas.width / img.naturalWidth, canvas.height / img.naturalHeight)
      : Math.min(canvas.width / img.naturalWidth, canvas.height / img.naturalHeight);
    var width = img.naturalWidth * scale;
    var height = img.naturalHeight * scale;
    context.drawImage(img, (canvas.width - width) / 2, (canvas.height - height) / 2, width, height);
    return canvas;
  }

  function jpegBytes(canvas, quality) {
    return toBlob(canvas, 'image/jpeg', quality).then(function (blob) { return blob.arrayBuffer(); }).then(function (buffer) {
      return new Uint8Array(buffer);
    });
  }

  function extensionFor(type) {
    if (type === 'image/png') { return 'png'; }
    if (type === 'image/webp') { return 'webp'; }
    return 'jpg';
  }

  function baseName(name) {
    return String(name || 'image').replace(/\.[^.]+$/, '').replace(/[\\/:*?"<>|]+/g, '-').slice(0, 60) || 'image';
  }

  /* ------------------------------------------------------------------
     Physical print resolution written into the exported file.
     JPEG: JFIF density fields. PNG: a pHYs chunk. Both are real headers
     that print software may honour; none are a guarantee.
     ------------------------------------------------------------------ */
  function patchJpegDensity(bytes, dpi) {
    if (bytes.length < 20 || bytes[0] !== 0xFF || bytes[1] !== 0xD8) { return null; }
    var density = Math.min(65535, Math.max(1, Math.round(dpi)));
    var index = 2;
    while (index + 4 < bytes.length) {
      if (bytes[index] !== 0xFF) { return null; }
      var marker = bytes[index + 1];
      if (marker === 0xFF) { index += 1; continue; }
      if (marker === 0xD8 || marker === 0x01 || (marker >= 0xD0 && marker <= 0xD7)) { index += 2; continue; }
      if (marker === 0xDA || marker === 0xD9) { return null; }
      var size = (bytes[index + 2] << 8) | bytes[index + 3];
      if (size < 2) { return null; }
      if (marker === 0xE0 && index + 4 + 14 <= bytes.length) {
        var start = index + 4;
        if (String.fromCharCode(bytes[start], bytes[start + 1], bytes[start + 2], bytes[start + 3], bytes[start + 4]) === 'JFIF\u0000') {
          var out = new Uint8Array(bytes);
          out[start + 7] = 1;
          out[start + 8] = density >> 8;
          out[start + 9] = density & 0xFF;
          out[start + 10] = density >> 8;
          out[start + 11] = density & 0xFF;
          return out;
        }
      }
      index += 2 + size;
    }
    return null;
  }

  function patchPngDensity(bytes, dpi) {
    if (bytes.length < 33 || bytes[0] !== 0x89 || bytes[1] !== 0x50) { return null; }
    var view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    var perMetre = Math.min(0xFFFFFFFF, Math.max(1, Math.round(dpi / 0.0254)));
    var index = 8;
    var insertAt = -1;
    while (index + 12 <= bytes.length) {
      var length = view.getUint32(index);
      var type = String.fromCharCode(bytes[index + 4], bytes[index + 5], bytes[index + 6], bytes[index + 7]);
      if (index === 8 && type !== 'IHDR') { return null; }
      if (type === 'pHYs' && length === 9) {
        var out = new Uint8Array(bytes);
        var outView = new DataView(out.buffer);
        outView.setUint32(index + 8, perMetre);
        outView.setUint32(index + 12, perMetre);
        out[index + 16] = 1;
        outView.setUint32(index + 17, crc32(out.subarray(index + 4, index + 17)));
        return out;
      }
      if (index === 8) { insertAt = index + 12 + length; }
      index += 12 + length;
    }
    if (insertAt < 12) { return null; }
    var chunk = new Uint8Array(21);
    var chunkView = new DataView(chunk.buffer);
    chunkView.setUint32(0, 9);
    chunk[4] = 0x70; chunk[5] = 0x48; chunk[6] = 0x59; chunk[7] = 0x73;
    chunkView.setUint32(8, perMetre);
    chunkView.setUint32(12, perMetre);
    chunk[16] = 1;
    chunkView.setUint32(17, crc32(chunk.subarray(4, 17)));
    var merged = new Uint8Array(bytes.length + chunk.length);
    merged.set(bytes.subarray(0, insertAt), 0);
    merged.set(chunk, insertAt);
    merged.set(bytes.subarray(insertAt), insertAt + chunk.length);
    return merged;
  }

  function withDpi(blob, type, dpi) {
    if (!(dpi > 0) || !isFinite(dpi)) { return Promise.resolve({ blob: blob, embedded: false }); }
    if (type !== 'image/jpeg' && type !== 'image/png') { return Promise.resolve({ blob: blob, embedded: false }); }
    return blob.arrayBuffer().then(function (buffer) {
      var bytes = new Uint8Array(buffer);
      var patched = type === 'image/jpeg' ? patchJpegDensity(bytes, dpi) : patchPngDensity(bytes, dpi);
      if (!patched) { return { blob: blob, embedded: false }; }
      return { blob: new Blob([patched], { type: type }), embedded: true };
    }).catch(function () { return { blob: blob, embedded: false }; });
  }

  /* ------------------------------------------------------------------
     PDF writer: real JPEG images embedded with /DCTDecode.
     ------------------------------------------------------------------ */
  function buildPdf(pages, settings) {
    var encoder = new TextEncoder();
    var chunks = [];
    var offsets = [];
    var length = 0;
    function put(value) {
      var data = typeof value === 'string' ? encoder.encode(value) : value;
      chunks.push(data);
      length += data.length;
    }
    function object(number, body) { offsets[number] = length; put(number + ' 0 obj\n' + body + '\nendobj\n'); }
    function stream(number, dict, data) {
      offsets[number] = length;
      put(number + ' 0 obj\n' + dict + '\nstream\n');
      put(data);
      put('\nendstream\nendobj\n');
    }
    var count = pages.length;
    var pageFirst = 3;
    var imageFirst = pageFirst + count;
    var contentFirst = imageFirst + count;
    var total = contentFirst + count;
    put('%PDF-1.4\n');
    object(1, '<< /Type /Catalog /Pages 2 0 R >>');
    var kids = [];
    for (var p = 0; p < count; p += 1) { kids.push((pageFirst + p) + ' 0 R'); }
    object(2, '<< /Type /Pages /Kids [' + kids.join(' ') + '] /Count ' + count + ' >>');

    var margin = Math.max(0, Math.min(Number(settings.margin) || 0, 144));
    var boxes = pages.map(function (page) {
      if (settings.paper === 'custom' && settings.size) {
        return [settings.size[0], settings.size[1]];
      }
      if (settings.paper === 'fit') {
        var points = [Math.max(24, page.width * 0.75), Math.max(24, page.height * 0.75)];
        if (settings.orientation === 'landscape' && points[1] > points[0]) { points = [points[1], points[0]]; }
        if (settings.orientation === 'portrait' && points[0] > points[1]) { points = [points[1], points[0]]; }
        return points;
      }
      var base = PAPER[settings.paper] || PAPER.a4;
      var landscape = settings.orientation === 'landscape' || (settings.orientation === 'auto' && page.width > page.height);
      return landscape ? [base[1], base[0]] : [base[0], base[1]];
    });

    pages.forEach(function (page, index) {
      var box = boxes[index];
      object(pageFirst + index, '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ' + box[0].toFixed(2) + ' ' + box[1].toFixed(2) +
        '] /Resources << /XObject << /Im0 ' + (imageFirst + index) + ' 0 R >> >> /Contents ' + (contentFirst + index) + ' 0 R >>');
    });
    pages.forEach(function (page, index) {
      stream(imageFirst + index, '<< /Type /XObject /Subtype /Image /Width ' + page.width + ' /Height ' + page.height +
        ' /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ' + page.data.length + ' >>', page.data);
    });
    pages.forEach(function (page, index) {
      var box = boxes[index];
      var availableWidth = Math.max(12, box[0] - margin * 2);
      var availableHeight = Math.max(12, box[1] - margin * 2);
      var scale = Math.min(availableWidth / page.width, availableHeight / page.height);
      var drawWidth = page.width * scale;
      var drawHeight = page.height * scale;
      var x = (box[0] - drawWidth) / 2;
      var y = (box[1] - drawHeight) / 2;
      var content = 'q\n' + drawWidth.toFixed(2) + ' 0 0 ' + drawHeight.toFixed(2) + ' ' + x.toFixed(2) + ' ' + y.toFixed(2) +
        ' cm\n/Im0 Do\nQ\n';
      var data = encoder.encode(content);
      stream(contentFirst + index, '<< /Length ' + data.length + ' >>', data);
    });
    var start = length;
    var rows = ['0000000000 65535 f '];
    for (var index = 1; index < total; index += 1) { rows.push(String(offsets[index] || 0).padStart(10, '0') + ' 00000 n '); }
    put('xref\n0 ' + total + '\n' + rows.join('\n') + '\n');
    put('trailer\n<< /Size ' + total + ' /Root 1 0 R >>\nstartxref\n' + start + '\n%%EOF\n');
    return new Blob(chunks, { type: 'application/pdf' });
  }

  /* ------------------------------------------------------------------
     ZIP writer (store method, UTF-8 names) for multi-file exports.
     ------------------------------------------------------------------ */
  var crcTable = null;
  function crc32(bytes) {
    if (!crcTable) {
      crcTable = new Uint32Array(256);
      for (var i = 0; i < 256; i += 1) {
        var value = i;
        for (var bit = 0; bit < 8; bit += 1) { value = value & 1 ? (0xEDB88320 ^ (value >>> 1)) : (value >>> 1); }
        crcTable[i] = value >>> 0;
      }
    }
    var crc = 0xFFFFFFFF;
    for (var index = 0; index < bytes.length; index += 1) { crc = crcTable[(crc ^ bytes[index]) & 0xFF] ^ (crc >>> 8); }
    return (crc ^ 0xFFFFFFFF) >>> 0;
  }

  function zipStore(files) {
    var encoder = new TextEncoder();
    var chunks = [];
    var central = [];
    var offset = 0;
    files.forEach(function (file) {
      var name = encoder.encode(file.name);
      var data = file.data;
      var crc = crc32(data);
      var local = new Uint8Array(30 + name.length);
      var lv = new DataView(local.buffer);
      lv.setUint32(0, 0x04034b50, true);
      lv.setUint16(4, 20, true);
      lv.setUint16(6, 0x0800, true);
      lv.setUint16(8, 0, true);
      lv.setUint32(14, crc, true);
      lv.setUint32(18, data.length, true);
      lv.setUint32(22, data.length, true);
      lv.setUint16(26, name.length, true);
      local.set(name, 30);
      chunks.push(local, data);

      var entry = new Uint8Array(46 + name.length);
      var ev = new DataView(entry.buffer);
      ev.setUint32(0, 0x02014b50, true);
      ev.setUint16(4, 20, true);
      ev.setUint16(6, 20, true);
      ev.setUint16(8, 0x0800, true);
      ev.setUint16(10, 0, true);
      ev.setUint32(16, crc, true);
      ev.setUint32(20, data.length, true);
      ev.setUint32(24, data.length, true);
      ev.setUint16(28, name.length, true);
      ev.setUint32(42, offset, true);
      entry.set(name, 46);
      central.push(entry);
      offset += local.length + data.length;
    });
    var centralSize = central.reduce(function (sum, entry) { return sum + entry.length; }, 0);
    var end = new Uint8Array(22);
    var ev2 = new DataView(end.buffer);
    ev2.setUint32(0, 0x06054b50, true);
    ev2.setUint16(8, files.length, true);
    ev2.setUint16(10, files.length, true);
    ev2.setUint32(12, centralSize, true);
    ev2.setUint32(16, offset, true);
    return new Blob(chunks.concat(central, [end]), { type: 'application/zip' });
  }

  /* ------------------------------------------------------------------
     JPEG metadata inspection (EXIF / XMP / ICC / comments).
     ------------------------------------------------------------------ */
  function stringAt(bytes, start, end, text) {
    if (start + text.length > end) { return false; }
    for (var i = 0; i < text.length; i += 1) { if (bytes[start + i] !== text.charCodeAt(i)) { return false; } }
    return true;
  }

  function jpegSegments(buffer) {
    var bytes = new Uint8Array(buffer);
    var view = new DataView(bytes.buffer);
    var segments = [];
    if (bytes.length < 4 || bytes[0] !== 0xFF || bytes[1] !== 0xD8) { return segments; }
    var index = 2;
    while (index < bytes.length - 1) {
      if (bytes[index] !== 0xFF) { break; }
      var marker = bytes[index + 1];
      if (marker === 0xFF) { index += 1; continue; }
      if (marker === 0xD8 || marker === 0x01 || (marker >= 0xD0 && marker <= 0xD7)) { index += 2; continue; }
      if (marker === 0xD9 || marker === 0xDA) { break; }
      if (index + 4 > bytes.length) { break; }
      var size = view.getUint16(index + 2);
      if (size < 2) { break; }
      var start = index + 4;
      var end = Math.min(index + 2 + size, bytes.length);
      var segment = { marker: marker, name: MARKER_NAMES[marker] || ('APP' + (marker - 0xE0)), size: size, tags: [] };
      if (marker === 0xE1 && stringAt(bytes, start, end, 'Exif')) {
        segment.name = 'APP1 EXIF';
        segment.tags = exifTags(bytes, start, end);
      } else if (marker === 0xE1 && stringAt(bytes, start, end, 'http://ns.adobe.com/xap/1.0/')) {
        segment.name = 'APP1 XMP';
      } else if (marker === 0xE2 && stringAt(bytes, start, end, 'ICC_PROFILE')) {
        segment.name = 'APP2 ICC profile';
      } else if (marker === 0xED) {
        segment.name = 'APP13 Photoshop IRB';
      }
      segments.push(segment);
      index = end;
    }
    return segments;
  }

  function exifTags(bytes, start, end) {
    var tags = [];
    var base = start + 6;
    if (base + 8 > end) { return tags; }
    var little = bytes[base] === 0x49;
    function u16(offset) { return little ? (bytes[offset] | (bytes[offset + 1] << 8)) : ((bytes[offset] << 8) | bytes[offset + 1]); }
    function u32(offset) {
      return little
        ? (bytes[offset] | (bytes[offset + 1] << 8) | (bytes[offset + 2] << 16) | (bytes[offset + 3] << 24)) >>> 0
        : (((bytes[offset] << 24) | (bytes[offset + 1] << 16) | (bytes[offset + 2] << 8) | bytes[offset + 3]) >>> 0);
    }
    if (u16(base + 2) !== 42) { return tags; }
    var pointers = { exif: 0, gps: 0 };

    function readIfd(offset) {
      if (offset + 2 > end) { return; }
      var count = u16(offset);
      if (count > 200) { return; }
      for (var i = 0; i < count; i += 1) {
        var entry = offset + 2 + i * 12;
        if (entry + 12 > end) { return; }
        var tag = u16(entry);
        var type = u16(entry + 2);
        var length = u32(entry + 4);
        var value = u32(entry + 8);
        if (tag === 0x8769) { pointers.exif = base + value; continue; }
        if (tag === 0x8825) { pointers.gps = base + value; continue; }
        var label = TAG_NAMES[tag];
        if (!label) { continue; }
        if (type === 2) {
          var textOffset = length > 4 ? base + value : entry + 8;
          var text = '';
          for (var c = 0; c < Math.min(length, 160); c += 1) {
            var code = bytes[textOffset + c];
            if (!code) { break; }
            text += String.fromCharCode(code);
          }
          if (text.trim()) { tags.push({ name: label, value: text.trim() }); }
        } else if (type === 3) {
          tags.push({ name: label, value: String(u16(entry + 8)) });
        } else if (type === 4 || type === 9) {
          tags.push({ name: label, value: String(u32(entry + 8)) });
        } else if (type === 5) {
          var pointer = base + value;
          var first = u32(pointer);
          var second = u32(pointer + 4);
          if (second) { tags.push({ name: label, value: (first / second).toFixed(2) }); }
        }
      }
    }
    readIfd(base + u32(base + 4));
    if (pointers.exif) { readIfd(pointers.exif); }
    if (pointers.gps) { tags.push({ name: 'GPS block', value: 'Present' }); }
    return tags;
  }

  function supportedVideoMime() {
    if (typeof MediaRecorder === 'undefined' || !MediaRecorder.isTypeSupported) { return ''; }
    var candidates = [
      'video/webm;codecs=vp9,opus', 'video/webm;codecs=vp8,opus', 'video/webm;codecs=vp9',
      'video/webm;codecs=vp8', 'video/webm', 'video/mp4;codecs=avc1.42E01E,mp4a.40.2', 'video/mp4'
    ];
    for (var i = 0; i < candidates.length; i += 1) {
      if (MediaRecorder.isTypeSupported(candidates[i])) { return candidates[i]; }
    }
    return '';
  }

  function waitFor(target, event) {
    return new Promise(function (resolve, reject) {
      function done() { target.removeEventListener(event, done); target.removeEventListener('error', failed); resolve(); }
      function failed() { target.removeEventListener(event, done); target.removeEventListener('error', failed); reject(new Error('The video could not be read by this browser.')); }
      target.addEventListener(event, done);
      target.addEventListener('error', failed);
    });
  }

  // Re-recording a video must not play its soundtrack out loud. Routing the
  // element's audio through Web Audio captures it without sending it to the
  // speakers.
  function captureVideoAudio(video) {
    var AudioContextClass = window.AudioContext || window.webkitAudioContext;
    if (!AudioContextClass) { return null; }
    try {
      if (!video.__etAudioContext) {
        var context = new AudioContextClass();
        var source = context.createMediaElementSource(video);
        var destination = context.createMediaStreamDestination();
        source.connect(destination);
        video.__etAudioContext = context;
        video.__etAudioDestination = destination;
      }
      var audioContext = video.__etAudioContext;
      if (audioContext.state === 'suspended' && audioContext.resume) { audioContext.resume(); }
      return video.__etAudioDestination.stream;
    } catch (error) {
      return null;
    }
  }

  // WebM files recorded by MediaRecorder often report an infinite duration.
  // Seeking past the end makes Chrome resolve the real duration.
  function measureDuration(video) {
    if (isFinite(video.duration) && video.duration > 0.2) { return Promise.resolve(video.duration); }
    return new Promise(function (resolve) {
      var settled = false;
      function settle() {
        if (settled) { return; }
        settled = true;
        var measured = isFinite(video.duration) ? video.duration : 0;
        try { video.currentTime = 0; } catch (error) { /* not seekable yet */ }
        resolve(measured);
      }
      video.addEventListener('durationchange', function () { if (isFinite(video.duration)) { settle(); } });
      try { video.currentTime = 1e101; } catch (error) { settle(); }
      setTimeout(settle, 1500);
    });
  }

  /* ==================================================================
     01 · Images to PDF
     ================================================================== */
  function imagesToPdf(root) {
    var section = toolView('images-to-pdf', 'Images to PDF',
      'Arrange JPG, PNG or WebP images and export a genuine multi-page PDF encoded in this browser. Nothing is uploaded.');
    root.appendChild(section);

    var workspace = el('div', { 'class': 'media-workspace' });
    var side = el('div', { 'class': 'media-controls' });
    var list = el('ol', { 'class': 'media-list', 'aria-label': 'Images in PDF order' });
    var paper = select('pdf-paper', [
      ['a4', 'A4 (210 × 297 mm)'], ['letter', 'US Letter (8.5 × 11 in)'],
      ['legal', 'US Legal (8.5 × 14 in)'], ['fit', 'Fit each image (no paper size)']
    ]);
    var orientation = select('pdf-orientation', [['auto', 'Automatic'], ['portrait', 'Portrait'], ['landscape', 'Landscape']]);
    var margin = numberInput('pdf-margin', 28, 0, 144, 1);
    var status = el('p', { 'class': 'media-status', text: 'Add at least one image to begin.' });
    var create = el('button', { type: 'button', text: 'Create PDF' });
    var reset = el('button', { type: 'button', 'class': 'secondary', text: 'Reset' });

    side.append(
      field('Page size', paper),
      field('Orientation', orientation),
      field('Margin (points)', margin, '1 point = 0.35 mm. 28 points ≈ 10 mm of white space.'),
      el('div', { 'class': 'media-toolbar' }, [create, reset]),
      status
    );
    workspace.append(side, el('div', {}, [list]));
    section.appendChild(workspace);
    var result = resultBox(section);

    var items = [];
    var timer = 0;

    function render() {
      list.replaceChildren();
      items.forEach(function (item, index) {
        var thumb = el('img', { 'class': 'media-thumb', alt: '', src: item.url });
        var up = el('button', { type: 'button', text: '↑', 'aria-label': 'Move ' + item.file.name + ' up' });
        var down = el('button', { type: 'button', text: '↓', 'aria-label': 'Move ' + item.file.name + ' down' });
        var remove = el('button', { type: 'button', text: 'Remove', 'aria-label': 'Remove ' + item.file.name });
        up.disabled = index === 0;
        down.disabled = index === items.length - 1;
        up.addEventListener('click', function () { move(index, index - 1); });
        down.addEventListener('click', function () { move(index, index + 1); });
        remove.addEventListener('click', function () {
          URL.revokeObjectURL(item.url);
          items.splice(index, 1);
          render();
          say(status, items.length ? items.length + ' image' + (items.length === 1 ? '' : 's') + ' ready.' : 'Add at least one image to begin.');
          result.hidden = true;
        });
        list.appendChild(el('li', {}, [thumb, el('strong', { text: item.file.name }), up, down, remove]));
      });
    }

    function move(from, to) {
      if (to < 0 || to >= items.length) { return; }
      var moved = items.splice(from, 1)[0];
      items.splice(to, 0, moved);
      render();
    }

    drop(section, 'pdf-images', {
      multiple: true,
      label: 'Add images for your PDF',
      onFiles: function (files) {
        try {
          checkImages(files, true).forEach(function (file) {
            loadImage(file).then(function (img) {
              items.push({ file: file, img: img, url: URL.createObjectURL(file) });
              render();
              say(status, items.length + ' image' + (items.length === 1 ? '' : 's') + ' ready.');
            }).catch(function (error) { say(status, error.message, true); });
          });
        } catch (error) { say(status, error.message, true); }
      }
    });

    reset.addEventListener('click', function () {
      items.forEach(function (item) { URL.revokeObjectURL(item.url); });
      items = [];
      render();
      result.hidden = true;
      say(status, 'Add at least one image to begin.');
    });

    create.addEventListener('click', function () {
      if (!items.length) { say(status, 'Add at least one image first.', true); return; }
      clearTimeout(timer);
      create.disabled = true;
      say(status, 'Encoding ' + items.length + ' page' + (items.length === 1 ? '' : 's') + '…');
      var pages = [];
      var chain = Promise.resolve();
      items.forEach(function (item) {
        chain = chain.then(function () {
          var canvas = toCanvas(item.img, item.img.naturalWidth, item.img.naturalHeight, '#ffffff');
          return jpegBytes(canvas, 0.92).then(function (data) {
            pages.push({ data: data, width: canvas.width, height: canvas.height });
          });
        });
      });
      chain.then(function () {
        var blob = buildPdf(pages, { paper: paper.value, margin: Number(margin.value), orientation: orientation.value });
        offer(result, [{
          blob: blob,
          name: 'everyday-images.pdf',
          label: pages.length + ' page PDF',
          detail: paper.options[paper.selectedIndex].text + ' · ' + fmtBytes(blob.size) + ' · images embedded as JPEG'
        }]);
        say(status, 'PDF created locally.');
      }).catch(function (error) {
        say(status, error.message, true);
      }).then(function () { create.disabled = false; });
    });
  }

  /* ==================================================================
     02 · Photo Compressor
     ================================================================== */
  function photoCompressor(root) {
    var section = toolView('photo-compressor', 'Photo Compressor',
      'Shrink a photo by resizing and re-encoding it locally, then compare the actual original and output sizes.');
    root.appendChild(section);

    var workspace = el('div', { 'class': 'media-workspace' });
    var side = el('div', { 'class': 'media-controls' });
    var status = el('p', { 'class': 'media-status', text: 'Choose a photo to compress it in this browser.' });
    var timer = 0;
    var schedule = function () { clearTimeout(timer); timer = setTimeout(process, 160); };
    var maxEdge = sliderPair('Maximum edge (px)', 240, 5000, 20, 1600, schedule);
    var quality = sliderPair('Quality (%)', 40, 100, 1, 80, schedule);
    var format = select('photo-format', [['image/jpeg', 'JPEG'], ['image/webp', 'WebP'], ['image/png', 'PNG (lossless)']]);
    format.addEventListener('change', schedule);
    side.append(maxEdge, quality, field('Output format', format, 'PNG is lossless and ignores the quality slider.'), status);

    var stage = el('div', { 'class': 'media-stage' });
    workspace.append(side, stage);
    section.appendChild(workspace);
    var result = resultBox(section);

    var source = null;
    var sourceFile = null;
    var previewUrl = '';

    function process() {
      if (!source || !sourceFile) { return; }
      var limit = maxEdge.getValue();
      var longest = Math.max(source.naturalWidth, source.naturalHeight);
      var ratio = Math.min(1, limit / longest);
      var canvas = toCanvas(source, source.naturalWidth * ratio, source.naturalHeight * ratio, format.value === 'image/png' ? null : '#ffffff');
      toBlob(canvas, format.value, Math.min(1, Math.max(0.4, quality.getValue() / 100))).then(function (blob) {
        var name = baseName(sourceFile.name) + '-compressed.' + extensionFor(format.value);
        var saved = sourceFile.size > 0 ? (100 - (blob.size / sourceFile.size) * 100) : 0;
        var previousPreview = previewUrl;
        previewUrl = URL.createObjectURL(blob);
        var preview = el('img', { 'class': 'media-preview', alt: 'Compressed preview', src: previewUrl });
        stage.replaceChildren(
          el('p', { 'class': 'media-stage-label', text: 'Output preview' }),
          el('div', { 'class': 'media-preview-wrap' }, [preview]),
          facts([
            ['Original', sourceFile.name + ' · ' + source.naturalWidth + ' × ' + source.naturalHeight + ' · ' + fmtBytes(sourceFile.size)],
            ['Output', canvas.width + ' × ' + canvas.height + ' · ' + fmtBytes(blob.size)],
            ['Change', saved >= 0 ? saved.toFixed(1) + '% smaller' : Math.abs(saved).toFixed(1) + '% larger'],
            ['Format', format.options[format.selectedIndex].text]
          ])
        );
        offer(result, [{ blob: blob, name: name, label: 'Compressed photo', detail: fmtBytes(sourceFile.size) + ' → ' + fmtBytes(blob.size) }]);
        if (previousPreview) { URL.revokeObjectURL(previousPreview); }
        say(status, 'Compressed locally to ' + fmtBytes(blob.size) + '.');
      }).catch(function (error) { say(status, error.message, true); });
    }

    drop(section, 'photo-input', {
      label: 'Choose a photo to compress',
      onFiles: function (files) {
        try {
          var list = checkImages(files, false);
          loadImage(list[0]).then(function (img) {
            source = img;
            sourceFile = list[0];
            maxEdge.setValue(Math.min(5000, Math.max(240, Math.round(Math.max(img.naturalWidth, img.naturalHeight) * 0.8))));
            say(status, 'Adjust the controls; the preview updates automatically.');
            process();
          }).catch(function (error) { say(status, error.message, true); });
        } catch (error) { say(status, error.message, true); }
      }
    });
  }

  /* ==================================================================
     03 · Video Compressor
     ================================================================== */
  function videoCompressor(root) {
    var section = toolView('video-compressor', 'Video Compressor',
      'Re-record a video in this browser with MediaRecorder. Output is WebM where supported; MP4 is never promised or mislabelled.');
    root.appendChild(section);

    var mime = supportedVideoMime();
    var workspace = el('div', { 'class': 'media-workspace' });
    var side = el('div', { 'class': 'media-controls' });
    var resolution = select('video-resolution', [
      ['0', 'Original resolution'], ['1080', '1080p (1920 × 1080)'], ['720', '720p (1280 × 720)'],
      ['480', '480p (854 × 480)'], ['360', '360p (640 × 360)']
    ]);
    var bitrate = sliderPair('Video bitrate (kbps)', 300, 8000, 100, 2500);
    var fps = select('video-fps', [['0', 'Original frame rate'], ['30', '30 fps'], ['24', '24 fps'], ['15', '15 fps']]);
    var keepAudio = el('input', { id: 'video-audio', type: 'checkbox' });
    keepAudio.checked = true;
    var start = el('button', { type: 'button', text: 'Compress video' });
    var cancel = el('button', { type: 'button', 'class': 'secondary', text: 'Cancel', hidden: '' });
    var bar = el('span');
    var progress = el('div', { 'class': 'media-progress', 'aria-hidden': 'true' }, [bar]);
    var status = el('p', { 'class': 'media-status', text: 'Choose a video up to 250 MB. It is decoded and re-recorded on this device.' });

    side.append(
      field('Output resolution', resolution, 'Downscaling only; the tool never upscales.'),
      bitrate,
      field('Frame rate', fps),
      field('Keep audio', keepAudio, 'Audio is kept only when this browser exposes the video audio track.'),
      el('div', { 'class': 'media-toolbar' }, [start, cancel]),
      progress,
      status
    );
    var stage = el('div', {}, [
      el('p', { 'class': 'media-note', text: mime ? 'This browser can record: ' + mime : 'This browser reports no MediaRecorder video format, so compression is unavailable here.' })
    ]);
    workspace.append(side, stage);
    section.appendChild(workspace);
    var result = resultBox(section);

    var file = null;
    var state = { url: '', recorder: null, stream: null, video: null, cancelled: false, frame: 0 };

    function cleanup() {
      if (state.frame) { cancelAnimationFrame(state.frame); state.frame = 0; }
      if (state.recorder && state.recorder.state !== 'inactive') {
        try { state.recorder.stop(); } catch (error) { /* already stopped */ }
      }
      if (state.video) {
        try { state.video.pause(); } catch (error) { /* not playing */ }
        if (state.video.__etAudioContext && state.video.__etAudioContext.close) {
          try { state.video.__etAudioContext.close(); } catch (error) { /* already closed */ }
        }
        state.video.src = '';
        state.video = null;
      }
      if (state.stream) {
        state.stream.getTracks().forEach(function (track) { track.stop(); });
        state.stream = null;
      }
      if (state.url) { URL.revokeObjectURL(state.url); state.url = ''; }
      state.recorder = null;
      bar.style.width = '0%';
      start.disabled = false;
      cancel.hidden = true;
    }

    drop(section, 'video-input', {
      accept: 'video/mp4,video/webm,video/quicktime,video/x-matroska,video/ogg',
      label: 'Choose a video',
      hint: 'MP4, WebM or MOV up to 250 MB',
      onFiles: function (files) {
        try {
          file = checkVideo(files && files[0]);
          result.hidden = true;
          say(status, 'Ready: ' + file.name + ' · ' + fmtBytes(file.size) + '.');
        } catch (error) {
          file = null;
          say(status, error.message, true);
        }
      }
    });

    cancel.addEventListener('click', function () {
      state.cancelled = true;
      say(status, 'Cancelling and releasing the video…');
      cleanup();
      say(status, 'Cancelled. Nothing was exported.');
    });

    start.addEventListener('click', function () {
      if (!file) { say(status, 'Choose a video first.', true); return; }
      if (!mime) { say(status, 'This browser cannot record video, so it cannot re-encode one.', true); return; }
      state.cancelled = false;
      start.disabled = true;
      cancel.hidden = false;
      say(status, 'Opening the video…');

      state.url = URL.createObjectURL(file);
      var video = document.createElement('video');
      video.src = state.url;
      video.playsInline = true;
      video.preload = 'auto';
      // Silent element, captured audio: the video is never heard while it is
      // being decoded and re-recorded.
      video.muted = true;
      state.video = video;

      waitFor(video, 'loadedmetadata').then(function () {
        return measureDuration(video);
      }).then(function (duration) {
        if (!duration) { throw new Error('This browser cannot read the length of that video, so it cannot be re-recorded reliably.'); }
        if (duration > MAX_VIDEO_SECONDS) {
          throw new Error('That video is ' + Math.round(duration / 60) + ' minutes long. Local re-encoding is limited to ' +
            (MAX_VIDEO_SECONDS / 60) + ' minutes so the tab does not run out of memory.');
        }
        return waitFor(video, 'canplay').then(function () { return duration; });
      }).then(function (duration) {
        var requested = Number(resolution.value) || 0;
        var scale = requested && video.videoHeight ? Math.min(1, requested / video.videoHeight) : 1;
        var width = Math.max(2, Math.round((video.videoWidth * scale) / 2) * 2);
        var height = Math.max(2, Math.round((video.videoHeight * scale) / 2) * 2);
        var canvas = document.createElement('canvas');
        canvas.width = width;
        canvas.height = height;
        var context = canvas.getContext('2d');
        var rate = Number(fps.value) || 30;
        var stream = canvas.captureStream(rate);
        var tracks = stream.getVideoTracks();
        if (keepAudio.checked) {
          var capturedAudio = captureVideoAudio(video);
          if (capturedAudio) { tracks = tracks.concat(capturedAudio.getAudioTracks()); }
        }
        state.stream = new MediaStream(tracks);
        var chunks = [];
        var recorder = new MediaRecorder(state.stream, { mimeType: mime, videoBitsPerSecond: bitrate.getValue() * 1000 });
        state.recorder = recorder;
        recorder.ondataavailable = function (event) { if (event.data && event.data.size) { chunks.push(event.data); } };
        var stopped = new Promise(function (resolve) { recorder.onstop = resolve; });

        function finish() {
          if (recorder.state !== 'inactive') { recorder.stop(); }
        }

        function draw() {
          if (state.cancelled) { return; }
          context.drawImage(video, 0, 0, width, height);
          var shown = Math.min(100, (video.currentTime / duration) * 100);
          bar.style.width = shown.toFixed(1) + '%';
          say(status, 'Re-encoding ' + shown.toFixed(0) + '% · ' + width + ' × ' + height + ' · ' +
            Math.round(video.currentTime) + 's of ' + Math.round(duration) + 's');
          if (video.ended || video.currentTime >= duration - 0.06) { finish(); return; }
          state.frame = requestAnimationFrame(draw);
        }

        recorder.start(250);
        video.play().then(function () {
          state.frame = requestAnimationFrame(draw);
        }).catch(function () {
          throw new Error('This browser blocked video playback, which MediaRecorder needs to capture frames.');
        });
        return stopped.then(function () {
          if (state.cancelled) { return; }
          var blob = new Blob(chunks, { type: mime.split(';')[0] });
          if (!blob.size) { throw new Error('The browser produced an empty recording, so nothing was exported.'); }
          var ext = /mp4/.test(mime) ? 'mp4' : 'webm';
          var label = /mp4/.test(mime) ? 'MP4 (H.264/AAC)' : 'WebM (VP8/VP9 + Opus)';
          var before = file.size;
          var after = blob.size;
          var previewUrl = URL.createObjectURL(blob);
          var preview = el('video', { class: 'media-preview', src: previewUrl, controls: '', playsinline: '' });
          stage.replaceChildren(
            el('p', { 'class': 'media-stage-label', text: 'Re-encoded output' }),
            el('div', { 'class': 'media-preview-wrap' }, [preview]),
            facts([
              ['Format', label],
              ['Image', width + ' × ' + height + ' at up to ' + rate + ' fps'],
              ['Audio', tracks.length > 1 ? 'Captured through Web Audio (silent if the source has none)' : 'Not available from this browser'],
              ['Size', fmtBytes(before) + ' → ' + fmtBytes(after) + (after < before ? ' (smaller)' : ' (larger)')]
            ])
          );
          offer(result, [{
            blob: blob,
            name: baseName(file.name) + '-compressed.' + ext,
            label: 'Compressed video (' + ext.toUpperCase() + ')',
            detail: 'Genuinely re-recorded · ' + fmtBytes(before) + ' → ' + fmtBytes(after)
          }]);
          say(status, 'Finished. The output was re-recorded, not renamed.');
        });
      }).catch(function (error) {
        say(status, error.message, true);
      }).then(function () {
        cleanup();
      });
    });
  }

  /* ==================================================================
     04 · Image Resizer & Converter
     ================================================================== */
  function imageResizer(root) {
    var section = toolView('image-resizer', 'Image Resizer & Converter',
      'Resize, crop or convert an image locally, then check the exported pixel dimensions and file type.');
    root.appendChild(section);

    var workspace = el('div', { 'class': 'media-workspace' });
    var side = el('div', { 'class': 'media-controls' });
    var width = numberInput('resize-width', 1200, 1, 12000, 1);
    var height = numberInput('resize-height', 800, 1, 12000, 1);
    var lock = el('input', { id: 'resize-lock', type: 'checkbox' });
    lock.checked = true;
    var mode = select('resize-mode', [['fit', 'Fit inside (keep every pixel)'], ['crop', 'Crop to fill'], ['stretch', 'Stretch to exact size']]);
    var format = select('resize-format', [['image/jpeg', 'JPEG'], ['image/png', 'PNG'], ['image/webp', 'WebP']]);
    var quality = sliderPair('Quality (%)', 40, 100, 1, 90);
    var status = el('p', { 'class': 'media-status', text: 'Choose an image to begin.' });
    var run = el('button', { type: 'button', text: 'Resize and convert' });
    side.append(
      el('div', { 'class': 'media-grid' }, [field('Width (px)', width), field('Height (px)', height)]),
      field('Keep aspect ratio', lock),
      field('Sizing mode', mode, 'Fit never crops or stretches; crop fills the box; stretch can distort.'),
      field('Output format', format),
      quality,
      el('div', { 'class': 'media-toolbar' }, [run]),
      status
    );
    var stage = el('div', {});
    workspace.append(side, stage);
    section.appendChild(workspace);
    var result = resultBox(section);

    var source = null;
    var sourceFile = null;
    var sourceUrl = '';
    var resultUrl = '';

    function showSourceUrl(file) {
      var previous = sourceUrl;
      sourceUrl = URL.createObjectURL(file);
      return { url: sourceUrl, previous: previous };
    }

    // Keep the ratio from whichever field the user is editing. Using
    // document.activeElement here was wrong: editing the width reset the width
    // from the old height instead of updating the height.
    function applyRatioFrom(field) {
      if (!source || !lock.checked) { return; }
      var ratio = source.naturalWidth / source.naturalHeight;
      if (field === 'width') {
        height.value = Math.max(1, Math.round(Number(width.value) / ratio));
      } else {
        width.value = Math.max(1, Math.round(Number(height.value) * ratio));
      }
    }

    width.addEventListener('input', function () { applyRatioFrom('width'); });
    height.addEventListener('input', function () { applyRatioFrom('height'); });

    drop(section, 'resize-input', {
      label: 'Choose an image to resize',
      onFiles: function (files) {
        try {
          var list = checkImages(files, false);
          loadImage(list[0]).then(function (img) {
            source = img;
            sourceFile = list[0];
            width.value = img.naturalWidth;
            height.value = img.naturalHeight;
            var shown = showSourceUrl(list[0]);
            stage.replaceChildren(el('div', { 'class': 'media-preview-wrap' }, [
              el('img', { 'class': 'media-preview', alt: 'Original preview', src: shown.url })
            ]), facts([
              ['Original', img.naturalWidth + ' × ' + img.naturalHeight + ' · ' + fmtBytes(list[0].size)],
              ['Aspect', (img.naturalWidth / img.naturalHeight).toFixed(3)]
            ]));
            if (shown.previous) { URL.revokeObjectURL(shown.previous); }
            result.hidden = true;
            say(status, 'Set a target size, then export.');
          }).catch(function (error) { say(status, error.message, true); });
        } catch (error) { say(status, error.message, true); }
      }
    });

    run.addEventListener('click', function () {
      if (!source) { say(status, 'Choose an image first.', true); return; }
      var targetWidth = Math.max(1, Math.round(Number(width.value) || source.naturalWidth));
      var targetHeight = Math.max(1, Math.round(Number(height.value) || source.naturalHeight));
      if (!canvasFits(targetWidth, targetHeight)) {
        say(status, 'That output size is too large for a browser canvas. Use at most ' + MAX_CANVAS_EDGE +
          ' px per side and ' + (MAX_CANVAS_PIXELS / 1e6) + ' megapixels in total.', true);
        return;
      }
      var canvas = document.createElement('canvas');
      canvas.width = targetWidth;
      canvas.height = targetHeight;
      drawCoverOrContain(canvas, source, mode.value, format.value === 'image/png' ? null : '#ffffff');
      toBlob(canvas, format.value, Math.min(1, Math.max(0.4, quality.getValue() / 100))).then(function (blob) {
        var name = baseName(sourceFile.name) + '-' + targetWidth + 'x' + targetHeight + '.' + extensionFor(format.value);
        var previousResult = resultUrl;
        resultUrl = URL.createObjectURL(blob);
        stage.replaceChildren(
          el('div', { 'class': 'media-preview-wrap' }, [el('img', { 'class': 'media-preview', alt: 'Resized preview', src: resultUrl })]),
          facts([
            ['Original', source.naturalWidth + ' × ' + source.naturalHeight],
            ['Exported', canvas.width + ' × ' + canvas.height],
            ['Aspect', (canvas.width / canvas.height).toFixed(3)],
            ['Size', fmtBytes(sourceFile.size) + ' → ' + fmtBytes(blob.size)]
          ])
        );
        offer(result, [{ blob: blob, name: name, label: 'Resized image', detail: canvas.width + ' × ' + canvas.height + ' · ' + fmtBytes(blob.size) }]);
        if (previousResult) { URL.revokeObjectURL(previousResult); }
        say(status, 'Exported at ' + canvas.width + ' × ' + canvas.height + '.');
      }).catch(function (error) { say(status, error.message, true); });
    });
  }

  /* ==================================================================
     05 · Remove Photo Metadata
     ================================================================== */
  function metadataRemover(root) {
    var section = toolView('remove-metadata', 'Remove Photo Metadata',
      'Inspect the hidden EXIF, XMP, ICC and comment blocks in a photo, then export a clean copy with the pixels re-encoded.');
    root.appendChild(section);

    var workspace = el('div', { 'class': 'media-workspace' });
    var side = el('div', { 'class': 'media-controls' });
    var status = el('p', { 'class': 'media-status', text: 'Choose a photo to see what it carries.' });
    var clean = el('button', { type: 'button', text: 'Remove metadata and export' });
    var listing = el('div', {});
    side.append(el('div', { 'class': 'media-toolbar' }, [clean]), status);
    workspace.append(side, listing);
    section.appendChild(workspace);
    var result = resultBox(section);

    var source = null;
    var sourceFile = null;
    var blocks = [];
    var previewUrl = '';

    drop(section, 'metadata-input', {
      label: 'Choose a photo to inspect',
      onFiles: function (files) {
        try {
          var list = checkImages(files, false);
          sourceFile = list[0];
          loadImage(sourceFile).then(function (img) {
            source = img;
            result.hidden = true;
            return sourceFile.arrayBuffer();
          }).then(function (buffer) {
            blocks = jpegSegments(buffer).filter(function (segment) {
              return segment.marker >= 0xE1 || segment.marker === 0xFE;
            });
            var rows = blocks.map(function (segment) {
              var tags = segment.tags.map(function (tag) { return tag.name + ': ' + tag.value; }).join(' · ');
              return ['• ' + segment.name, fmtBytes(segment.size) + (tags ? ' — ' + tags : '')];
            });
            var previousPreview = previewUrl;
            previewUrl = URL.createObjectURL(sourceFile);
            listing.replaceChildren(
              el('div', { 'class': 'media-preview-wrap' }, [el('img', { 'class': 'media-preview', alt: 'Original preview', src: previewUrl })]),
              el('h2', { text: 'Blocks found (' + blocks.length + ')' }),
              blocks.length ? facts(rows) : el('p', { 'class': 'media-note', text: 'No JPEG EXIF, XMP, ICC or comment blocks were found in this file. A re-encode still drops any unknown ancillary data.' })
            );
            if (previousPreview) { URL.revokeObjectURL(previousPreview); }
            say(status, blocks.length ? 'Found ' + blocks.length + ' metadata block' + (blocks.length === 1 ? '' : 's') + '.' : 'No removable JPEG blocks were found.');
          }).catch(function (error) { say(status, error.message, true); });
        } catch (error) { say(status, error.message, true); }
      }
    });

    clean.addEventListener('click', function () {
      if (!source || !sourceFile) { say(status, 'Choose a photo first.', true); return; }
      var type = sourceFile.type === 'image/png' ? 'image/png' : 'image/jpeg';
      var canvas = toCanvas(source, source.naturalWidth, source.naturalHeight, type === 'image/png' ? null : '#ffffff');
      toBlob(canvas, type, 0.94).then(function (blob) {
        return blob.arrayBuffer().then(function (buffer) {
          var exported = jpegSegments(buffer);
          var personal = exported.filter(function (segment) {
            return segment.marker === 0xE1 || segment.marker === 0xED || segment.marker === 0xFE;
          }).length;
          var profiles = exported.filter(function (segment) { return segment.marker === 0xE2; }).length;
          var name = baseName(sourceFile.name) + '-clean.' + extensionFor(type);
          var detail = type === 'image/jpeg'
            ? 'Pixels re-encoded · ' + personal + ' personal metadata block' + (personal === 1 ? '' : 's') + ' and ' + profiles +
              ' colour-profile block' + (profiles === 1 ? '' : 's') + ' in the exported file (verified). An ICC colour profile is not personal data.'
            : 'PNG re-encoded · JPEG metadata blocks cannot exist in PNG output';
          offer(result, [{ blob: blob, name: name, label: 'Clean photo', detail: detail + ' · ' + fmtBytes(blob.size) }]);
          say(status, 'Removed ' + blocks.length + ' block' + (blocks.length === 1 ? '' : 's') + '; the data is gone from the exported file.');
          listing.appendChild(facts([
            ['Source', fmtBytes(sourceFile.size)],
            ['Export', fmtBytes(blob.size)],
            ['Rearranged', 'Pixels were decoded and re-encoded, so no original bytes survive.']
          ]));
        });
      }).catch(function (error) { say(status, error.message, true); });
    });
  }

  /* ==================================================================
     Directory cards + bootstrap
     ================================================================== */
  function mediaCategory() {
    var directory = document.getElementById('directory');
    if (!directory || document.getElementById('group-media')) { return; }
    var entries = [
      ['images-to-pdf', 'Images to PDF', 'Order images and export a real multi-page PDF.', 'pdf jpg png webp multipage print letter a4'],
      ['photo-compressor', 'Photo Compressor', 'Resize and re-encode a photo, with real size savings.', 'compress photo shrink quality jpeg webp kb mb'],
      ['video-compressor', 'Video Compressor', 'Re-record a video to WebM at a lower bitrate.', 'video compress webm bitrate resolution reencode'],
      ['image-resizer', 'Image Resizer & Converter', 'Set exact pixels, crop, and change the format.', 'resize crop convert dimensions pixels jpg png webp'],
      ['remove-metadata', 'Remove Photo Metadata', 'See the hidden EXIF, then export a clean copy.', 'exif metadata gps camera privacy strip remove'],
      ['blur-sensitive', 'Blur Sensitive Details', 'Blur, pixelate or black out faces and documents.', 'blur pixelate redact face licence plate address privacy'],
      ['screenshot-cleaner', 'Screenshot Cleaner', 'Crop clutter, add padding, borders and a canvas.', 'screenshot padding background border rounded crop mockup'],
      ['id-photo-maker', 'Passport / ID Photo Maker', 'Verified country sizes, custom dimensions, DPI and print sheets.', 'passport id visa photo size custom mm cm inch dpi sheet a4 print country'],
      ['comparison-maker', 'Before-and-After Maker', 'Swipe, side-by-side, aligned and labelled.', 'before after compare swipe side by side progress labels'],
      ['document-scanner', 'Document Scanner', 'Correct corners, clean the page, export a PDF.', 'scan document scan pdf perspective corners grayscale receipt']
    ];
    var group = el('section', { 'class': 'group', 'aria-labelledby': 'group-media' });
    group.appendChild(el('h2', { id: 'group-media', text: 'Images & Documents' }));
    var cards = el('div', { 'class': 'cards' });
    entries.forEach(function (entry, index) {
      var search = (entry[0] + ' ' + entry[1] + ' ' + entry[2] + ' ' + entry[3]).toLowerCase();
      cards.appendChild(el('a', { 'class': 'card', href: '#' + entry[0], 'data-search': search }, [
        el('p', { 'class': 'card-num', text: String(index + 16).padStart(2, '0') }),
        el('p', { 'class': 'media-card-tag', text: 'Local processing' }),
        el('h3', { text: entry[1] }),
        el('p', { 'class': 'card-desc', text: entry[2] }),
        el('span', { 'class': 'card-open', text: 'Open tool' })
      ]));
    });
    group.appendChild(cards);
    directory.appendChild(group);
  }

  MT.addTool(imagesToPdf);
  MT.addTool(photoCompressor);
  MT.addTool(videoCompressor);
  MT.addTool(imageResizer);
  MT.addTool(metadataRemover);

  MT.ui = {
    el: el, fmtBytes: fmtBytes, saveBlob: saveBlob, say: say, toBlob: toBlob, loadImage: loadImage,
    checkImages: checkImages, drop: drop, toolView: toolView, resultBox: resultBox, offer: offer,
    facts: facts, toCanvas: toCanvas, buildPdf: buildPdf, zipStore: zipStore, select: select,
    field: field, numberInput: numberInput, colorInput: colorInput, sliderPair: sliderPair,
    baseName: baseName, extensionFor: extensionFor, canvasFits: canvasFits, withDpi: withDpi,
    safeFileName: safeFileName, MAX_CANVAS_EDGE: MAX_CANVAS_EDGE, MAX_CANVAS_PIXELS: MAX_CANVAS_PIXELS
  };

  window.initMediaTools = function () {
    var root = document.querySelector('main .wrap') || document.querySelector('main');
    if (!root) { return; }
    mediaCategory();
    MT.tools.forEach(function (tool) {
      try { tool(root); } catch (error) { console.error('A media tool failed to start.', error); }
    });
    var search = document.getElementById('tool-search');
    if (search) { search.dispatchEvent(new Event('input', { bubbles: true })); }
  };
})();
