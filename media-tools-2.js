/* Everyday Tools — interactive media editors. Everything stays on this device. */
(function () {
  'use strict';

  var MT = window.MT;
  if (!MT || !MT.ui) { return; }
  var ui = MT.ui;
  var el = ui.el;
  var fmtBytes = ui.fmtBytes;
  var saveBlob = ui.saveBlob;
  var say = ui.say;
  var toBlob = ui.toBlob;
  var loadImage = ui.loadImage;
  var checkImages = ui.checkImages;
  var drop = ui.drop;
  var toolView = ui.toolView;
  var resultBox = ui.resultBox;
  var offer = ui.offer;
  var facts = ui.facts;
  var buildPdf = ui.buildPdf;
  var zipStore = ui.zipStore;
  var select = ui.select;
  var field = ui.field;
  var numberInput = ui.numberInput;
  var colorInput = ui.colorInput;
  var sliderPair = ui.sliderPair;
  var withDpi = ui.withDpi;
  var canvasFits = ui.canvasFits;

  // Canvas 2D filters are the only way to blur pixels inside a canvas. Where
  // they are missing, a blur region must never be exported unmodified, so it
  // falls back to pixelation.
  var canvasFilterSupport = null;
  function canBlurWithFilter() {
    if (canvasFilterSupport === null) {
      var probe = document.createElement('canvas');
      var context = probe.getContext('2d');
      canvasFilterSupport = typeof context.filter === 'string';
    }
    return canvasFilterSupport;
  }

  function roundRect(context, x, y, width, height, radius) {
    var r = Math.max(0, Math.min(radius, Math.min(width, height) / 2));
    context.beginPath();
    context.moveTo(x + r, y);
    context.lineTo(x + width - r, y);
    context.quadraticCurveTo(x + width, y, x + width, y + r);
    context.lineTo(x + width, y + height - r);
    context.quadraticCurveTo(x + width, y + height, x + width - r, y + height);
    context.lineTo(x + r, y + height);
    context.quadraticCurveTo(x, y + height, x, y + height - r);
    context.lineTo(x, y + r);
    context.quadraticCurveTo(x, y, x + r, y);
    context.closePath();
  }

  function bytesOf(blob) { return blob.arrayBuffer().then(function (buffer) { return new Uint8Array(buffer); }); }

  function dragCanvas(target, handlers) {
    target.addEventListener('pointerdown', function (event) {
      if (event.button !== 0) { return; }
      event.preventDefault();
      try { target.setPointerCapture(event.pointerId); } catch (error) { /* synthetic pointers cannot be captured */ }
      var started = handlers.start(event);
      function move(moveEvent) { handlers.move(moveEvent, started); }
      function end(endEvent) {
        target.removeEventListener('pointermove', move);
        target.removeEventListener('pointerup', end);
        target.removeEventListener('pointercancel', end);
        if (handlers.end) { handlers.end(endEvent, started); }
      }
      target.addEventListener('pointermove', move);
      target.addEventListener('pointerup', end);
      target.addEventListener('pointercancel', end);
    });
  }

  /* ==================================================================
     06 · Blur faces and sensitive details
     ================================================================== */
  function blurTool(root) {
    var section = toolView('blur-sensitive', 'Blur Sensitive Details',
      'Cover faces, plates, addresses or document numbers with blur, pixelation or solid redaction. Multiple regions, move, resize, undo and redo; the export is flattened.');
    root.appendChild(section);

    var workspace = el('div', { 'class': 'media-workspace' });
    var side = el('div', { 'class': 'media-controls' });
    var status = el('p', { 'class': 'media-status', text: 'Choose a photo, then drag on it to cover anything sensitive.' });
    var style = select('blur-style', [['blur', 'Blur'], ['pixelate', 'Pixelate'], ['solid', 'Solid redaction']]);
    var strength = sliderPair('Strength (px)', 2, 60, 1, 12);
    var colour = colorInput('blur-colour', '#1c1b18');
    var undoButton = el('button', { type: 'button', 'class': 'secondary', text: 'Undo' });
    var redoButton = el('button', { type: 'button', 'class': 'secondary', text: 'Redo' });
    var deleteButton = el('button', { type: 'button', 'class': 'secondary', text: 'Delete region' });
    var clearButton = el('button', { type: 'button', 'class': 'secondary', text: 'Clear all' });
    var exportButton = el('button', { type: 'button', text: 'Apply and export PNG' });

    side.append(
      field('Redaction style', style),
      strength,
      field('Solid colour', colour, 'Only the solid style uses this colour.'),
      el('div', { 'class': 'media-toolbar' }, [undoButton, redoButton, deleteButton, clearButton]),
      el('div', { 'class': 'media-toolbar' }, [exportButton]),
      el('p', { 'class': 'media-note', text: 'Drag empty space to add a region, drag inside to move it, drag a corner handle to resize. Arrow keys nudge the selected region; Delete removes it; Ctrl+Z and Ctrl+Shift+Z undo and redo.' }),
      status
    );
    var stage = el('div', {});
    workspace.append(side, stage);
    section.appendChild(workspace);
    var result = resultBox(section);

    var image = null;
    var imageFile = null;
    var canvas = null;
    var context = null;
    var regions = [];
    var selected = -1;
    var history = [];
    var future = [];
    var dragState = null;

    function snapshot() {
      history.push(JSON.stringify(regions));
      if (history.length > 60) { history.shift(); }
      future = [];
    }

    function restore(list) {
      regions = JSON.parse(list);
      selected = regions.length ? Math.min(selected, regions.length - 1) : -1;
      draw();
    }

    function scaleFactor() {
      if (!canvas) { return 1; }
      var rect = canvas.getBoundingClientRect();
      return rect.width ? canvas.width / rect.width : 1;
    }

    function hitTest(point) {
      var tolerance = 14 * scaleFactor();
      for (var index = regions.length - 1; index >= 0; index -= 1) {
        var r = regions[index];
        if (point.x > r.x - tolerance && point.x < r.x + r.w + tolerance && point.y > r.y - tolerance && point.y < r.y + r.h + tolerance) {
          return index;
        }
      }
      return -1;
    }

    function handleAt(point) {
      if (selected < 0 || !regions[selected]) { return ''; }
      var r = regions[selected];
      var tolerance = 16 * scaleFactor();
      var handles = {
        nw: { x: r.x, y: r.y }, ne: { x: r.x + r.w, y: r.y },
        sw: { x: r.x, y: r.y + r.h }, se: { x: r.x + r.w, y: r.y + r.h }
      };
      var found = '';
      Object.keys(handles).forEach(function (key) {
        if (Math.abs(point.x - handles[key].x) < tolerance && Math.abs(point.y - handles[key].y) < tolerance) { found = key; }
      });
      return found;
    }

    function pointIn(event) {
      var rect = canvas.getBoundingClientRect();
      return {
        x: (event.clientX - rect.left) * (canvas.width / rect.width),
        y: (event.clientY - rect.top) * (canvas.height / rect.height)
      };
    }

    function paintRegions(target, width, height) {
      target.clearRect(0, 0, width, height);
      target.drawImage(image, 0, 0, width, height);
      regions.forEach(function (region) { paintRegion(target, region); });
    }

    function pixelateRegion(target, region, strength) {
      var size = Math.max(2, Math.round(strength));
      var smallWidth = Math.max(1, Math.round(region.w / size));
      var smallHeight = Math.max(1, Math.round(region.h / size));
      var small = document.createElement('canvas');
      small.width = smallWidth;
      small.height = smallHeight;
      small.getContext('2d').drawImage(image, region.x, region.y, region.w, region.h, 0, 0, smallWidth, smallHeight);
      target.save();
      target.beginPath();
      target.rect(region.x, region.y, region.w, region.h);
      target.clip();
      target.imageSmoothingEnabled = false;
      target.drawImage(small, 0, 0, smallWidth, smallHeight, region.x, region.y, region.w, region.h);
      target.restore();
    }

    function paintRegion(target, region) {
      var r = region;
      if (r.effect === 'solid') {
        target.save();
        target.fillStyle = r.colour || '#1c1b18';
        target.fillRect(r.x, r.y, r.w, r.h);
        target.restore();
        return;
      }
      if (r.effect === 'pixelate' || (r.effect === 'blur' && !canBlurWithFilter())) {
        pixelateRegion(target, r, r.effect === 'blur' ? Math.max(6, r.strength) : r.strength);
        return;
      }
      target.save();
      target.beginPath();
      target.rect(r.x, r.y, r.w, r.h);
      target.clip();
      target.filter = 'blur(' + Math.max(1, Math.round(r.strength)) + 'px)';
      target.drawImage(image, 0, 0, canvas.width, canvas.height);
      target.filter = 'none';
      target.restore();
    }

    function draw() {
      if (!context) { return; }
      paintRegions(context, canvas.width, canvas.height);
      var region = regions[selected];
      if (!region) { return; }
      var unit = Math.max(1, Math.round(canvas.width / 900));
      context.save();
      context.lineWidth = unit;
      context.strokeStyle = '#1a5f4a';
      context.setLineDash([6 * unit, 4 * unit]);
      context.strokeRect(region.x, region.y, region.w, region.h);
      context.setLineDash([]);
      var handle = 11 * scaleFactor();
      [[region.x, region.y], [region.x + region.w, region.y], [region.x, region.y + region.h], [region.x + region.w, region.y + region.h]]
        .forEach(function (point) {
          context.fillStyle = '#fff';
          context.strokeStyle = '#1a5f4a';
          context.fillRect(point[0] - handle / 2, point[1] - handle / 2, handle, handle);
          context.strokeRect(point[0] - handle / 2, point[1] - handle / 2, handle, handle);
        });
      context.restore();
    }

    function resize(region, handle, point, start) {
      var left = start.x;
      var top = start.y;
      var right = start.x + start.w;
      var bottom = start.y + start.h;
      if (handle.indexOf('w') !== -1) { left = point.x; }
      if (handle.indexOf('e') !== -1) { right = point.x; }
      if (handle.indexOf('n') !== -1) { top = point.y; }
      if (handle.indexOf('s') !== -1) { bottom = point.y; }
      region.x = Math.min(left, right);
      region.y = Math.min(top, bottom);
      region.w = Math.max(16, Math.abs(right - left));
      region.h = Math.max(16, Math.abs(bottom - top));
    }

    exportButton.addEventListener('click', function () {
      if (!image) { say(status, 'Choose a photo first.', true); return; }
      if (!regions.length) { say(status, 'Add at least one region to redact.', true); return; }
      paintRegions(context, canvas.width, canvas.height);
      toBlob(canvas, 'image/png').then(function (blob) {
        var name = String(imageFile.name).replace(/\.[^.]+$/, '') + '-redacted.png';
        offer(result, [{
          blob: blob, name: name, label: 'Redacted image',
          detail: regions.length + ' region' + (regions.length === 1 ? '' : 's') + ' flattened into ' + canvas.width + ' × ' + canvas.height + ' pixels · ' + fmtBytes(blob.size)
        }]);
        say(status, 'Redaction applied to the actual pixels and exported as PNG.');
        draw();
      }).catch(function (error) { say(status, error.message, true); });
    });

    undoButton.addEventListener('click', function () {
      if (!history.length) { return; }
      future.push(JSON.stringify(regions));
      restore(history.pop());
    });
    redoButton.addEventListener('click', function () {
      if (!future.length) { return; }
      history.push(JSON.stringify(regions));
      restore(future.pop());
    });
    deleteButton.addEventListener('click', function () {
      if (selected < 0) { return; }
      snapshot();
      regions.splice(selected, 1);
      selected = -1;
      draw();
    });
    clearButton.addEventListener('click', function () {
      if (!regions.length) { return; }
      snapshot();
      regions = [];
      selected = -1;
      draw();
    });
    style.addEventListener('change', function () { applyStyleToSelected(); });
    strength.querySelector('input[type=range]').addEventListener('input', function () { applyStyleToSelected(); });
    colour.addEventListener('input', function () { applyStyleToSelected(); });

    function applyStyleToSelected() {
      if (selected < 0) { return; }
      regions[selected].effect = style.value;
      regions[selected].strength = strength.getValue();
      regions[selected].colour = colour.value;
      draw();
    }

    drop(section, 'blur-input', {
      label: 'Choose a photo to redact',
      onFiles: function (files) {
        try {
          var list = checkImages(files, false);
          loadImage(list[0]).then(function (img) {
            image = img;
            imageFile = list[0];
            regions = [];
            selected = -1;
            history = [];
            future = [];
            canvas = el('canvas', { 'class': 'media-canvas', tabindex: '0', 'aria-label': 'Photo with redaction regions' });
            canvas.width = img.naturalWidth;
            canvas.height = img.naturalHeight;
            context = canvas.getContext('2d');
            stage.replaceChildren(el('div', { 'class': 'media-canvas-wrap' }, [canvas]));
            result.hidden = true;
            draw();
            say(status, canBlurWithFilter()
              ? 'Drag on the photo to cover a face, plate or number.'
              : 'This browser cannot blur inside canvas; blur regions are exported as pixelation instead. Drag to cover anything sensitive.');

            dragCanvas(canvas, {
              start: function (event) {
                var point = pointIn(event);
                var handle = handleAt(point);
                if (handle) {
                  snapshot();
                  dragState = { mode: 'resize', handle: handle, start: Object.assign({}, regions[selected]) };
                  return dragState;
                }
                var index = hitTest(point);
                if (index !== -1) {
                  snapshot();
                  selected = index;
                  dragState = { mode: 'move', origin: point, start: Object.assign({}, regions[index]) };
                  draw();
                  return dragState;
                }
                snapshot();
                regions.push({
                  x: point.x, y: point.y, w: 16, h: 16,
                  effect: style.value, strength: strength.getValue(), colour: colour.value
                });
                selected = regions.length - 1;
                dragState = { mode: 'create', origin: point, start: Object.assign({}, regions[selected]) };
                return dragState;
              },
              move: function (event, state) {
                if (!state || selected < 0) { return; }
                var point = pointIn(event);
                var region = regions[selected];
                if (state.mode === 'move') {
                  region.x = Math.max(0, Math.min(canvas.width - region.w, state.start.x + (point.x - state.origin.x)));
                  region.y = Math.max(0, Math.min(canvas.height - region.h, state.start.y + (point.y - state.origin.y)));
                } else if (state.mode === 'resize') {
                  resize(region, state.handle, point, state.start);
                } else {
                  region.x = Math.min(state.origin.x, point.x);
                  region.y = Math.min(state.origin.y, point.y);
                  region.w = Math.max(16, Math.abs(point.x - state.origin.x));
                  region.h = Math.max(16, Math.abs(point.y - state.origin.y));
                }
                draw();
              }
            });

            canvas.addEventListener('keydown', function (event) {
              if (selected < 0) { return; }
              var region = regions[selected];
              var step = event.shiftKey ? 10 : 1;
              var handled = true;
              if (event.key === 'ArrowLeft') { region.x -= step; }
              else if (event.key === 'ArrowRight') { region.x += step; }
              else if (event.key === 'ArrowUp') { region.y -= step; }
              else if (event.key === 'ArrowDown') { region.y += step; }
              else if (event.key === 'Delete' || event.key === 'Backspace') { snapshot(); regions.splice(selected, 1); selected = -1; }
              else if ((event.ctrlKey || event.metaKey) && String(event.key).toLowerCase() === 'z') {
                if (event.shiftKey) { redoButton.click(); } else { undoButton.click(); }
              } else { handled = false; }
              if (handled) { event.preventDefault(); draw(); }
            });
          }).catch(function (error) { say(status, error.message, true); });
        } catch (error) { say(status, error.message, true); }
      }
    });
  }

  /* ==================================================================
     07 · Screenshot Cleaner
     ================================================================== */
  function screenshotCleaner(root) {
    var section = toolView('screenshot-cleaner', 'Screenshot Cleaner',
      'Crop away browser clutter, add balanced padding, a background, rounded corners and a border, then export the polished screenshot.');
    root.appendChild(section);

    var workspace = el('div', { 'class': 'media-workspace' });
    var side = el('div', { 'class': 'media-controls' });
    var status = el('p', { 'class': 'media-status', text: 'Choose a screenshot, then drag the crop box over the part worth keeping.' });
    var padding = sliderPair('Padding (px)', 0, 200, 4, 48);
    var radius = sliderPair('Corner radius (px)', 0, 120, 2, 12);
    var borderWidth = sliderPair('Border width (px)', 0, 24, 1, 1);
    var background = colorInput('screenshot-bg', '#f6f4ef');
    var borderColour = colorInput('screenshot-border', '#d8d4cb');
    var canvasMode = select('screenshot-canvas', [['auto', 'Fit to the crop (auto)'], ['custom', 'Custom canvas size']]);
    var customWidth = numberInput('screenshot-width', 1200, 1, 12000, 1);
    var customHeight = numberInput('screenshot-height', 800, 1, 12000, 1);
    var offsetX = numberInput('screenshot-x', 0, -4000, 4000, 1);
    var offsetY = numberInput('screenshot-y', 0, -4000, 4000, 1);
    var exportButton = el('button', { type: 'button', text: 'Export PNG' });
    var previewStage = el('div', { 'class': 'media-sheet' });
    var cropZone = el('div', { 'class': 'media-sheet' });

    side.append(
      padding, radius, borderWidth,
      el('div', { 'class': 'media-grid' }, [
        field('Background', background),
        field('Border colour', borderColour)
      ]),
      field('Canvas', canvasMode, 'Custom size keeps the padding and border around the cropped image.'),
      el('div', { 'class': 'media-grid' }, [field('Canvas width (px)', customWidth), field('Canvas height (px)', customHeight)]),
      el('div', { 'class': 'media-grid' }, [field('Shift X (px)', offsetX), field('Shift Y (px)', offsetY)]),
      el('div', { 'class': 'media-toolbar' }, [exportButton]),
      status
    );
    workspace.append(side, el('div', {}, [cropZone, previewStage]));
    section.appendChild(workspace);
    var result = resultBox(section);

    var image = null;
    var imageFile = null;
    var crop = { x: 0, y: 0, w: 0, h: 0 };
    var cropCanvas = null;
    var cropContext = null;
    var dragState = null;

    function outputSize() {
      var border = borderWidth.getValue();
      var pad = padding.getValue();
      if (canvasMode.value === 'custom') {
        return { width: Math.max(1, Number(customWidth.value) || 1), height: Math.max(1, Number(customHeight.value) || 1) };
      }
      return {
        width: Math.max(1, Math.round(crop.w + pad * 2 + border * 2)),
        height: Math.max(1, Math.round(crop.h + pad * 2 + border * 2))
      };
    }

    function drawPreview() {
      if (!image) { return; }
      var size = outputSize();
      var scale = Math.min(1, 760 / Math.max(size.width, size.height));
      var canvas = document.createElement('canvas');
      canvas.width = Math.max(1, Math.round(size.width * scale));
      canvas.height = Math.max(1, Math.round(size.height * scale));
      var context = canvas.getContext('2d');
      context.scale(scale, scale);
      context.fillStyle = background.value;
      context.fillRect(0, 0, size.width, size.height);
      var border = borderWidth.getValue();
      var pad = padding.getValue();
      var x = pad + border + Number(offsetX.value);
      var y = pad + border + Number(offsetY.value);
      var width = Math.max(1, crop.w);
      var height = Math.max(1, crop.h);
      context.save();
      roundRect(context, x, y, width, height, radius.getValue());
      context.clip();
      context.drawImage(image, crop.x, crop.y, crop.w, crop.h, x, y, width, height);
      context.restore();
      if (border > 0) {
        context.save();
        context.strokeStyle = borderColour.value;
        context.lineWidth = border;
        roundRect(context, x + border / 2, y + border / 2, width - border, height - border, radius.getValue());
        context.stroke();
        context.restore();
      }
      previewStage.replaceChildren(
        el('p', { 'class': 'media-stage-label', text: 'Preview at ' + Math.round(scale * 100) + '% · export is ' + size.width + ' × ' + size.height }),
        canvas,
        facts([
          ['Crop', Math.round(crop.w) + ' × ' + Math.round(crop.h) + ' at ' + Math.round(crop.x) + ', ' + Math.round(crop.y)],
          ['Output', size.width + ' × ' + size.height],
          ['Padding', padding.getValue() + ' px'],
          ['Border', borderWidth.getValue() + ' px']
        ])
      );
    }

    function drawCropBox() {
      if (!cropContext) { return; }
      var canvas = cropCanvas;
      cropContext.clearRect(0, 0, canvas.width, canvas.height);
      cropContext.drawImage(image, 0, 0, canvas.width, canvas.height);
      var unit = Math.max(1, canvas.width / 900);
      cropContext.save();
      cropContext.fillStyle = 'rgba(28,27,24,.48)';
      cropContext.fillRect(0, 0, canvas.width, crop.y);
      cropContext.fillRect(0, crop.y + crop.h, canvas.width, canvas.height - crop.y - crop.h);
      cropContext.fillRect(0, crop.y, crop.x, crop.h);
      cropContext.fillRect(crop.x + crop.w, crop.y, canvas.width - crop.x - crop.w, crop.h);
      cropContext.strokeStyle = '#1a5f4a';
      cropContext.lineWidth = 2 * unit;
      cropContext.strokeRect(crop.x, crop.y, crop.w, crop.h);
      var handle = 12 * unit;
      [[crop.x, crop.y], [crop.x + crop.w, crop.y], [crop.x, crop.y + crop.h], [crop.x + crop.w, crop.y + crop.h]].forEach(function (point) {
        cropContext.fillStyle = '#fff';
        cropContext.fillRect(point[0] - handle / 2, point[1] - handle / 2, handle, handle);
        cropContext.strokeStyle = '#1a5f4a';
        cropContext.strokeRect(point[0] - handle / 2, point[1] - handle / 2, handle, handle);
      });
      cropContext.restore();
    }

    function pointIn(event) {
      var rect = cropCanvas.getBoundingClientRect();
      return {
        x: (event.clientX - rect.left) * (cropCanvas.width / rect.width),
        y: (event.clientY - rect.top) * (cropCanvas.height / rect.height)
      };
    }

    function nearCorner(point) {
      var unit = Math.max(1, cropCanvas.width / 900);
      var tolerance = 18 * unit;
      var corners = {
        nw: { x: crop.x, y: crop.y }, ne: { x: crop.x + crop.w, y: crop.y },
        sw: { x: crop.x, y: crop.y + crop.h }, se: { x: crop.x + crop.w, y: crop.y + crop.h }
      };
      var found = '';
      Object.keys(corners).forEach(function (key) {
        if (Math.abs(point.x - corners[key].x) < tolerance && Math.abs(point.y - corners[key].y) < tolerance) { found = key; }
      });
      return found;
    }

    exportButton.addEventListener('click', function () {
      if (!image) { say(status, 'Choose a screenshot first.', true); return; }
      var size = outputSize();
      var canvas = document.createElement('canvas');
      canvas.width = size.width;
      canvas.height = size.height;
      var context = canvas.getContext('2d');
      context.fillStyle = background.value;
      context.fillRect(0, 0, size.width, size.height);
      var border = borderWidth.getValue();
      var pad = padding.getValue();
      var x = pad + border + Number(offsetX.value);
      var y = pad + border + Number(offsetY.value);
      context.save();
      roundRect(context, x, y, crop.w, crop.h, radius.getValue());
      context.clip();
      context.drawImage(image, crop.x, crop.y, crop.w, crop.h, x, y, crop.w, crop.h);
      context.restore();
      if (border > 0) {
        context.strokeStyle = borderColour.value;
        context.lineWidth = border;
        roundRect(context, x + border / 2, y + border / 2, crop.w - border, crop.h - border, radius.getValue());
        context.stroke();
      }
      toBlob(canvas, 'image/png').then(function (blob) {
        offer(result, [{
          blob: blob, name: 'screenshot-clean.png', label: 'Clean screenshot',
          detail: size.width + ' × ' + size.height + ' · ' + fmtBytes(blob.size)
        }]);
        say(status, 'Exported at ' + size.width + ' × ' + size.height + '. The crop and styling are baked into the PNG.');
      }).catch(function (error) { say(status, error.message, true); });
    });

    [padding, radius, borderWidth].forEach(function (control) {
      var input = control.querySelector('input[type=range]');
      if (input) { input.addEventListener('input', drawPreview); }
    });
    [background, borderColour, canvasMode, customWidth, customHeight, offsetX, offsetY].forEach(function (control) {
      control.addEventListener('input', drawPreview);
      control.addEventListener('change', drawPreview);
    });

    drop(section, 'screenshot-input', {
      label: 'Choose a screenshot',
      onFiles: function (files) {
        try {
          var list = checkImages(files, false);
          loadImage(list[0]).then(function (img) {
            image = img;
            imageFile = list[0];
            crop = { x: 0, y: 0, w: img.naturalWidth, h: img.naturalHeight };
            customWidth.value = img.naturalWidth + padding.getValue() * 2;
            customHeight.value = img.naturalHeight + padding.getValue() * 2;
            cropCanvas = el('canvas', { 'class': 'media-canvas', tabindex: '0', 'aria-label': 'Crop box over the screenshot' });
            cropCanvas.width = img.naturalWidth;
            cropCanvas.height = img.naturalHeight;
            cropContext = cropCanvas.getContext('2d');
            cropZone.replaceChildren(
              el('div', { 'class': 'media-canvas-wrap' }, [cropCanvas]),
              el('p', { 'class': 'media-stage-label', text: 'Drag the box to move it, drag a corner to resize, or drag outside to start a new box.' })
            );
            result.hidden = true;
            drawCropBox();
            drawPreview();
            say(status, 'Drag the crop box over the part to keep, then export.');

            dragCanvas(cropCanvas, {
              start: function (event) {
                var point = pointIn(event);
                var corner = nearCorner(point);
                if (corner) {
                  dragState = { mode: 'resize', corner: corner, start: Object.assign({}, crop) };
                } else if (point.x > crop.x && point.x < crop.x + crop.w && point.y > crop.y && point.y < crop.y + crop.h) {
                  dragState = { mode: 'move', origin: point, start: Object.assign({}, crop) };
                } else {
                  var width = Math.min(crop.w, Math.max(32, cropCanvas.width - point.x));
                  crop = { x: point.x, y: point.y, w: width, h: Math.min(crop.h, Math.max(32, cropCanvas.height - point.y)) };
                  dragState = { mode: 'resize', corner: 'se', start: Object.assign({}, crop) };
                }
                return dragState;
              },
              move: function (event, state) {
                if (!state) { return; }
                var point = pointIn(event);
                if (state.mode === 'move') {
                  crop.x = Math.max(0, Math.min(cropCanvas.width - crop.w, state.start.x + (point.x - state.origin.x)));
                  crop.y = Math.max(0, Math.min(cropCanvas.height - crop.h, state.start.y + (point.y - state.origin.y)));
                } else {
                  var left = state.start.x;
                  var top = state.start.y;
                  var right = state.start.x + state.start.w;
                  var bottom = state.start.y + state.start.h;
                  if (state.corner.indexOf('w') !== -1) { left = point.x; }
                  if (state.corner.indexOf('e') !== -1) { right = point.x; }
                  if (state.corner.indexOf('n') !== -1) { top = point.y; }
                  if (state.corner.indexOf('s') !== -1) { bottom = point.y; }
                  left = Math.max(0, left);
                  top = Math.max(0, top);
                  right = Math.min(cropCanvas.width, right);
                  bottom = Math.min(cropCanvas.height, bottom);
                  crop.x = Math.min(left, right);
                  crop.y = Math.min(top, bottom);
                  crop.w = Math.max(16, Math.abs(right - left));
                  crop.h = Math.max(16, Math.abs(bottom - top));
                }
                drawCropBox();
                drawPreview();
              }
            });
          }).catch(function (error) { say(status, error.message, true); });
        } catch (error) { say(status, error.message, true); }
      }
    });

  }

  /* ==================================================================
     08 · Passport / ID Photo Maker
     ================================================================== */
  var PRESETS = [
    {
      id: 'in', country: 'India', doc: 'Passport photo', mm: [35, 45], px: [630, 810],
      pxNote: 'Official digital requirement (Passport Seva ICAO guideline).',
      background: 'White', hex: '#ffffff', backgroundNote: 'Plain white background.',
      face: 'Face covers about 80–85% of the photo height (digital guideline).',
      source: 'https://mportal.passportindia.gov.in/pdf/Guidelines_for_ICAO_Compliant_Photographs_for_Passport_Applications.pdf',
      sourceLabel: 'Passport Seva — ICAO photo guideline', verified: '3 Dec 2026'
    },
    {
      id: 'us', country: 'United States', doc: 'Passport photo', mm: [51, 51], px: [600, 600],
      pxNote: '600 × 600 is derived from 2 × 2 in at 300 dpi; the State Department publishes file-size limits, not a pixel minimum.',
      background: 'White or off-white', hex: '#ffffff', backgroundNote: 'Plain white or off-white, without shadows or texture.',
      face: 'Chin to top of head 25–35 mm (about 49–69% of the height).',
      source: 'https://travel.state.gov/en/passports/apply/help/photos.html',
      sourceLabel: 'U.S. Department of State — photo requirements', verified: '3 Dec 2026'
    },
    {
      id: 'uk', country: 'United Kingdom', doc: 'Passport photo', mm: [35, 45], px: [600, 750],
      pxNote: 'Official digital minimum is 600 × 750 px, 50 KB to 10 MB.',
      background: 'Plain light-coloured', hex: '#f2f1ee', backgroundNote: 'Print: plain cream or light grey. Digital: plain light background.',
      face: 'Chin to crown 29–34 mm on printed photos.',
      source: 'https://www.gov.uk/government/publications/photographic-standards/photo-standards-accessible',
      sourceLabel: 'HM Passport Office — photo standards', verified: '3 Dec 2026'
    },
    {
      id: 'ca', country: 'Canada', doc: 'Passport photo', mm: [50, 70], px: [1200, 1800],
      pxNote: 'Official digital: 3:2 portrait, 1200 × 1800 to 3000 × 4500 px, 200 KB to 5 MB.',
      background: 'Plain white or light-coloured', hex: '#ffffff', backgroundNote: 'Plain white or light background that clearly contrasts with the face.',
      face: 'Chin to crown 45–50% of the image height on digital photos, 31–36 mm on prints.',
      source: 'https://www.canada.ca/en/immigration-refugees-citizenship/services/canadian-passports/photos.html',
      sourceLabel: 'Government of Canada — passport photos', verified: '3 Dec 2026',
      note: 'Canada requires a commercial photographer or photo studio. Home-printed or scanned printed photos are not accepted.'
    },
    {
      id: 'au', country: 'Australia', doc: 'Passport photo', mm: [35, 45], px: [413, 531],
      pxNote: 'No official digital pixel specification is published; 413 × 531 is 35 × 45 mm at 300 dpi.',
      background: 'Plain white or light grey', hex: '#ffffff', backgroundNote: 'Plain white or light grey that contrasts with the face.',
      face: 'Chin to crown 32–36 mm. Accepted width is 35–40 mm and height 45–50 mm.',
      source: 'https://www.passports.gov.au/getting-passport-how-it-works/photo-requirements',
      sourceLabel: 'Australian Passport Office — photo requirements', verified: '3 Dec 2026'
    },
    {
      id: 'nz', country: 'New Zealand', doc: 'Passport photo (digital)', mm: [35, 45], px: [1200, 1600],
      pxNote: 'Official digital: 3:4 portrait, 900–4500 px wide and 1200–6000 px high, 250 KB to 5 MB. 1200 × 1600 is an in-range output, not an official single value.',
      background: 'Plain light', hex: '#f4f3f0', backgroundNote: 'Plain, light background with a clear gap around the head.',
      face: 'Include head, shoulders and upper chest with space around the head.',
      source: 'https://www.passports.govt.nz/passport-photos',
      sourceLabel: 'New Zealand Passports — photo requirements', verified: '3 Dec 2026'
    },
    {
      id: 'de', country: 'Germany', doc: 'Passport photo', mm: [35, 45], px: [413, 531],
      pxNote: 'No official pixel dimensions are published; 413 × 531 is 35 × 45 mm at 300 dpi.',
      background: 'Plain light grey', hex: '#e9e7e1', backgroundNote: 'Monochromatic and shadow-free, preferably light grey, contrasting with hair and face.',
      face: 'Face height 70–80% of the photo; the stencil gives an optimal 32–36 mm.',
      source: 'https://www.bmi.bund.de/SharedDocs/downloads/EN/publikationen/2025/BMI25021-photo-examples-en.pdf?__blob=publicationFile&v=5',
      sourceLabel: 'German BMI — biometric photo examples', verified: '3 Dec 2026'
    },
    {
      id: 'fr', country: 'France', doc: 'Passport photo', mm: [35, 45], px: [413, 531],
      pxNote: 'No official pixel dimensions are published; 413 × 531 is 35 × 45 mm at 300 dpi.',
      background: 'Plain light background', hex: '#e8e6df', backgroundNote: 'Plain light background such as light blue or light grey. White is not accepted.',
      face: 'Chin to top of the skull 32–36 mm, hair excluded.',
      source: 'https://passeport.ants.gouv.fr/tout-savoir/la-photographie-d-identite',
      sourceLabel: 'ANTS — identity photo requirements', verified: '3 Dec 2026'
    },
    {
      id: 'jp', country: 'Japan', doc: 'Passport photo', mm: [35, 45], px: [413, 531],
      pxNote: 'No official pixel dimensions are published; 413 × 531 is 35 × 45 mm at 300 dpi.',
      background: 'White recommended', hex: '#ffffff', backgroundNote: 'No patterned or distracting background; white is recommended and pale blue is also accepted.',
      face: 'Top of head to chin 34 ± 2 mm.',
      source: 'https://www.mofa.go.jp/mofaj/toko/passport/ic_photo.html',
      sourceLabel: 'MOFA Japan — passport photo standards', verified: '3 Dec 2026'
    },
    {
      id: 'cn', country: 'China', doc: 'Passport photo (online)', mm: null, px: [420, 560],
      pxNote: 'Published Chinese application guidance allows 354 × 472 to 420 × 560 px at a 3:4 ratio; 420 × 560 is the upper bound used here.',
      background: 'White or light blue', hex: '#ffffff', backgroundNote: 'White or light blue.',
      face: 'The online guide gives framing guidance rather than a numeric head height.',
      source: 'https://s.nia.gov.cn/mps/bszy/qcwbzpzy/zpzy/202405/t20240528_1001.html',
      sourceLabel: 'National Immigration Administration — photo guide', verified: '3 Dec 2026',
      note: 'No official print size in millimetres was found, so printable sheets are disabled for this preset.'
    },
    {
      id: 'kr', country: 'South Korea', doc: 'Passport photo', mm: [35, 45], px: [413, 531],
      pxNote: '413 × 531 px is the officially recommended size for online applications.',
      background: 'White', hex: '#ffffff', backgroundNote: 'Plain white, even and unmarked.',
      face: 'Crown (excluding hair) to chin 32–36 mm.',
      source: 'https://overseas.mofa.go.kr/jp-sendai-ko/brd/m_659/view.do?seq=1334107',
      sourceLabel: 'MOFA Korea — passport photo rules', verified: '3 Dec 2026'
    },
    {
      id: 'ae', country: 'United Arab Emirates', doc: 'Passport photo', mm: [35, 45], px: [413, 531],
      pxNote: 'No official pixel dimensions found; 413 × 531 is 35 × 45 mm at 300 dpi.',
      background: 'White', hex: '#ffffff', backgroundNote: 'White in the ICP passport manual; plain light-coloured in the photo guide.',
      face: '70–80% of the photo height.',
      source: 'https://icp.gov.ae/wp-content/uploads/2021/11/icao_english.pdf',
      sourceLabel: 'ICP — personal photo specifications', verified: '3 Dec 2026'
    },
    {
      id: 'sg', country: 'Singapore', doc: 'Passport photo', mm: [35, 45], px: [400, 514],
      pxNote: '400 × 514 px for online e-Service submissions.',
      background: 'Plain white', hex: '#ffffff', backgroundNote: 'Plain white; light grey is specified for applicants with white hair.',
      face: 'Chin to crown 25–35 mm.',
      source: 'https://www.ica.gov.sg/photo-guidelines',
      sourceLabel: 'ICA Singapore — photo guidelines', verified: '3 Dec 2026'
    },
    {
      id: 'my-child', country: 'Malaysia', doc: 'Child under 4 (print)', mm: [35, 50], px: [413, 591],
      pxNote: '413 × 591 is 35 × 50 mm at 300 dpi.',
      background: 'White, shadowless', hex: '#ffffff', backgroundNote: 'White and shadowless.',
      face: 'Face 25–30 mm, about 50–60% of the photo.',
      source: 'https://www.imi.gov.my/index.php/en/main-services/passport/malaysian-international-passport/',
      sourceLabel: 'Malaysian Immigration — passport photos', verified: '3 Dec 2026',
      note: 'Adults are photographed by live capture at the passport office; this preset is the published child print size only.'
    },
    {
      id: 'my', country: 'Malaysia', doc: 'Adult passport (live capture)', mm: null, px: null,
      background: 'Not published', hex: '#ffffff',
      face: 'Not published.',
      source: 'https://www.imi.gov.my/index.php/en/main-services/passport/malaysian-international-passport/',
      sourceLabel: 'Malaysian Immigration — passport photos', verified: '3 Dec 2026',
      note: 'The Department photographs adults at the passport division, so no submitted print size is published. No preset can be applied.'
    },
    {
      id: 'sa', country: 'Saudi Arabia', doc: 'Absher photo', mm: null, px: null,
      background: 'Not published', hex: '#ffffff',
      face: 'Not published.',
      source: 'https://www.absher.sa/wps/vanityurl/en/guide/Issue-National-Id-for-family-member',
      sourceLabel: 'Absher — national ID guide', verified: '3 Dec 2026',
      note: 'Absher’s public guidance reviewed does not publish dimensions, pixel sizes or a background colour. Follow the instructions shown in Absher; no preset is applied.'
    },
    {
      id: 'ph', country: 'Philippines', doc: 'Passport photo', mm: null, px: null,
      background: 'Not published', hex: '#ffffff',
      face: 'Not published.',
      source: 'https://dfa.gov.ph/100-passport-information/143-guidelines-on-capturing-your-photo',
      sourceLabel: 'DFA — photo-capture guidelines', verified: '3 Dec 2026',
      note: 'The DFA captures the photo and biometrics at the consular office, so no applicant-uploaded print size is published.'
    },
    {
      id: 'icao', country: 'Other countries', doc: 'ICAO baseline 35 × 45 mm', mm: [35, 45], px: [413, 531],
      pxNote: '413 × 531 is 35 × 45 mm at 300 dpi.',
      background: 'Plain light', hex: '#f3f2ee', backgroundNote: 'Plain light background that contrasts with the face and hair.',
      face: 'Face height about 70–80% of the photo.',
      source: 'https://www.icao.int/publications/pages/publication.aspx?docnum=9303',
      sourceLabel: 'ICAO Doc 9303 — machine-readable travel documents', verified: '3 Dec 2026',
      note: 'A generic ICAO baseline for countries without a published national preset. It is not a national rule; check your own authority.'
    }
  ];

  function mmToPx(mm) { return Math.round((mm * 300) / 25.4); }

  function hexToRgb(hex) {
    var value = String(hex || '#ffffff').replace('#', '');
    if (value.length === 3) { value = value.split('').map(function (part) { return part + part; }).join(''); }
    return {
      r: parseInt(value.slice(0, 2), 16) || 0,
      g: parseInt(value.slice(2, 4), 16) || 0,
      b: parseInt(value.slice(4, 6), 16) || 0
    };
  }

  function idPhotoMaker(root) {
    var section = toolView('id-photo-maker', 'Passport / ID Photo Maker',
      'Crop a photo to a verified country size or your own dimensions, choose the DPI, export JPEG, PNG or WebP, and print sheets at exact physical size.');
    root.appendChild(section);

    var MIN_DPI = 50;
    var MAX_DPI = 1200;
    var MAX_SIDE = 8000;
    var MAX_PIXELS = 40e6;
    var MM_PER_INCH = 25.4;
    var UNIT_MM = { mm: 1, cm: 10, 'in': 25.4 };
    var UNIT_STEP = { mm: 0.1, cm: 0.1, 'in': 0.001, px: 1 };
    var UNIT_LIMIT = { mm: 300, cm: 30, 'in': 12, px: MAX_SIDE };
    var PAPER_MM = { a4: [210, 297], a5: [148, 210], letter: [215.9, 279.4] };
    var SHEET_DPI = 300;

    var workspace = el('div', { 'class': 'media-workspace' });
    var side = el('div', { 'class': 'media-controls' });
    var status = el('p', { 'class': 'media-status', text: 'Choose a portrait photo, then pick a size.' });

    function safeUrl(value) {
      return /^https?:\/\//i.test(String(value || '')) ? String(value) : '#';
    }

    function clamp(value, min, max) {
      return Math.min(max, Math.max(min, value));
    }

    function fmtMm(value) {
      var rounded = Math.round(Number(value) * 10) / 10;
      return String(rounded);
    }

    /* ---- Sizing mode -------------------------------------------------- */
    var modeGroup = el('div', { 'class': 'media-modes', role: 'radiogroup', 'aria-label': 'Sizing mode' });
    function modeOption(value, labelText) {
      var label = el('label');
      var input = el('input', { type: 'radio', name: 'id-mode', value: value });
      label.append(input, el('span', { text: labelText }));
      modeGroup.appendChild(label);
      return input;
    }
    var modePreset = modeOption('preset', 'Country presets');
    var modeCustom = modeOption('custom', 'Custom size');
    modePreset.checked = true;
    var modeHint = el('p', { 'class': 'media-note', text: 'Official sizes with a cited source. Matching a size is never a guarantee of acceptance.' });

    /* ---- Country presets (unchanged, verified data) ------------------- */
    var presetPanel = el('div', { 'class': 'media-panel' });
    var options = [];
    PRESETS.forEach(function (entry) {
      var label = entry.country + ' — ' + entry.doc + (entry.mm ? ' · ' + entry.mm[0] + ' × ' + entry.mm[1] + ' mm' : ' · size not published');
      options.push([entry.id, label, Boolean(entry.missing || (!entry.mm && !entry.px))]);
    });
    var country = el('select', { id: 'id-preset' });
    options.forEach(function (entry) {
      var option = el('option', { value: entry[0], text: entry[1] });
      if (entry[2]) { option.disabled = true; option.text = entry[1] + ' — no preset'; }
      country.appendChild(option);
    });
    var presetFacts = el('div', {});
    presetPanel.append(field('Country and document', country), presetFacts);

    /* ---- Custom size -------------------------------------------------- */
    var customPanel = el('div', { 'class': 'media-panel', hidden: '' });
    var unit = select('id-unit', [['mm', 'Millimetres (mm)'], ['cm', 'Centimetres (cm)'], ['in', 'Inches (in)'], ['px', 'Pixels (px)']], 'mm');
    var widthInput = numberInput('id-width', 35, 2, 300, 0.1);
    var heightInput = numberInput('id-height', 45, 2, 300, 0.1);
    widthInput.setAttribute('aria-label', 'Photo width in millimetres');
    heightInput.setAttribute('aria-label', 'Photo height in millimetres');
    var lockToggle = el('input', { id: 'id-lock', type: 'checkbox' });
    lockToggle.checked = true;
    var ratioNote = el('p', { 'class': 'media-note', text: 'Ratio locked.' });
    var dpiSelect = select('id-dpi', [
      ['300', '300 DPI (print standard)'], ['600', '600 DPI'], ['150', '150 DPI'],
      ['72', '72 DPI (screen)'], ['custom', 'Custom DPI']
    ], '300');
    var customDpiInput = numberInput('id-custom-dpi', 300, MIN_DPI, MAX_DPI, 1);
    var customDpiField = field('Custom DPI', customDpiInput, 'Between ' + MIN_DPI + ' and ' + MAX_DPI + ' DPI.');
    customDpiField.hidden = true;
    var fitSelect = select('id-fit', [
      ['crop', 'Crop to fill (recommended)'],
      ['contain', 'Fit inside (background fills the gaps)'],
      ['stretch', 'Stretch to exact size']
    ]);
    var fitWarning = el('p', { 'class': 'media-warning', text: 'Stretching changes the face proportions; most passport authorities reject a distorted photo.', hidden: '' });
    var customError = el('p', { 'class': 'media-warning', hidden: '' });
    var customFacts = el('div', {});
    customPanel.append(
      el('div', { 'class': 'media-grid' }, [field('Width', widthInput), field('Height', heightInput)]),
      field('Unit', unit, 'Changing the unit keeps the intended physical size; pixels follow the DPI.'),
      field('Lock aspect ratio', lockToggle),
      ratioNote,
      field('Print resolution', dpiSelect, 'Converts millimetres, centimetres and inches into pixels.'),
      customDpiField,
      field('Fit the photo', fitSelect, 'Crop fills the frame without distortion. Fit shows the whole photo. Stretch can distort it.'),
      fitWarning,
      customError,
      customFacts
    );

    /* ---- Shared crop, output and sheet controls ------------------------ */
    var zoom = sliderPair('Zoom (%)', 50, 400, 5, 100);
    var background = colorInput('id-background', '#ffffff');
    var useBackground = el('input', { id: 'id-use-background', type: 'checkbox' });
    useBackground.checked = true;
    var replaceBackground = el('input', { id: 'id-replace-bg', type: 'checkbox' });
    var keyColour = colorInput('id-key-colour', '#ffffff');
    var keyTolerance = sliderPair('Colour tolerance', 0, 150, 5, 45);
    var rotateLeft = el('button', { type: 'button', 'class': 'secondary', text: 'Rotate 90° left' });
    var rotateRight = el('button', { type: 'button', 'class': 'secondary', text: 'Rotate 90° right' });
    var resetCrop = el('button', { type: 'button', 'class': 'secondary', text: 'Reset crop' });
    var formatSelect = select('id-format', [['image/jpeg', 'JPEG'], ['image/png', 'PNG (lossless)'], ['image/webp', 'WebP']]);
    var quality = sliderPair('Quality (%)', 50, 100, 1, 92);
    var qualityNote = el('p', { 'class': 'media-note', text: 'JPEG and WebP use this quality; PNG is lossless.' });
    var addButton = el('button', { type: 'button', text: 'Add this size to the export' });
    var zipButton = el('button', { type: 'button', 'class': 'secondary', text: 'Download all as ZIP' });

    var webpSupported = false;
    try {
      var probe = document.createElement('canvas');
      webpSupported = probe.toDataURL('image/webp').indexOf('data:image/webp') === 0;
    } catch (error) { webpSupported = false; }
    if (!webpSupported) {
      var webpOption = formatSelect.querySelector('option[value="image/webp"]');
      if (webpOption) { webpOption.disabled = true; webpOption.text = 'WebP (not supported by this browser)'; }
    }

    var sheetPaper = select('id-sheet-paper', [
      ['a4', 'A4 (210 × 297 mm)'], ['a5', 'A5 (148 × 210 mm)'],
      ['letter', 'Letter (8.5 × 11 in)'], ['custom', 'Custom paper']
    ], 'a4');
    var paperW = numberInput('id-paper-w', 100, 50, 420, 1);
    var paperH = numberInput('id-paper-h', 150, 50, 420, 1);
    var customPaperFields = el('div', { 'class': 'media-grid' },
      [field('Paper width (mm)', paperW), field('Paper height (mm)', paperH)]);
    customPaperFields.hidden = true;
    var sheetOrientation = select('id-sheet-orientation', [['portrait', 'Portrait'], ['landscape', 'Landscape']], 'portrait');
    var sheetMargin = numberInput('id-sheet-margin', 8, 0, 30, 1);
    var sheetGapX = numberInput('id-sheet-gap-x', 3, 0, 30, 1);
    var sheetGapY = numberInput('id-sheet-gap-y', 3, 0, 30, 1);
    var sheetCopies = numberInput('id-sheet-copies', 6, 1, 60, 1);
    var sheetButton = el('button', { type: 'button', text: 'Create printable PDF sheet' });

    side.append(
      modeGroup,
      modeHint,
      presetPanel,
      customPanel,
      el('h2', { 'class': 'media-subhead', text: 'Crop and background' }),
      zoom,
      el('div', { 'class': 'media-toolbar' }, [rotateLeft, rotateRight, resetCrop]),
      el('div', { 'class': 'media-grid' }, [
        field('Background fill', background),
        field('Use this background', useBackground, 'Fills the gaps behind the crop.')
      ]),
      field('Replace a plain background', replaceBackground, 'Colour-key replacement for uniform studio backgrounds. It is not an AI cut-out and will not isolate a busy scene.'),
      el('div', { 'class': 'media-grid' }, [field('Colour to replace', keyColour), keyTolerance]),
      el('h2', { 'class': 'media-subhead', text: 'Output' }),
      el('div', { 'class': 'media-grid' }, [field('Format', formatSelect), quality]),
      qualityNote,
      el('p', { 'class': 'media-note', text: 'Print size is only a hint: JPEG and PNG exports carry the DPI in their file header, but some print applications ignore it. Set the physical size and DPI manually in the print dialog when it matters.' }),
      el('div', { 'class': 'media-toolbar' }, [addButton, zipButton]),
      status,
      el('h2', { 'class': 'media-subhead', text: 'Printable sheet' }),
      field('Paper', sheetPaper, 'The photo is always placed at its exact physical size; copies are limited, never scaled, to make them fit.'),
      customPaperFields,
      field('Orientation', sheetOrientation),
      el('div', { 'class': 'media-grid media-grid--three' }, [
        field('Margin (mm)', sheetMargin),
        field('Spacing across (mm)', sheetGapX),
        field('Spacing down (mm)', sheetGapY)
      ]),
      field('Copies', sheetCopies),
      el('div', { 'class': 'media-toolbar' }, [sheetButton])
    );

    var stage = el('div', { 'class': 'media-sheet' });
    var exportList = el('ol', { 'class': 'media-list', 'aria-label': 'Photos ready to download' });
    var sheetInfo = el('p', { 'class': 'media-note', text: 'The printable sheet preview appears here once a photo is loaded.' });
    var sheetPreview = el('div', { 'class': 'media-sheet-preview' });
    var stageWrap = el('div', {}, [
      el('p', { 'class': 'media-stage-label', text: 'Drag the photo to position it inside the frame. The frame is the exported image, edge to edge.' }),
      stage,
      el('h2', { text: 'Photos ready' }),
      exportList,
      el('p', { 'class': 'media-note', text: 'Matching a size does not guarantee government acceptance. Lighting, shadows, expression and background rules still apply; follow your authority’s guidance.' }),
      el('h2', { text: 'Printable sheet preview' }),
      sheetInfo,
      sheetPreview
    ]);
    workspace.append(side, stageWrap);
    section.appendChild(workspace);
    var result = resultBox(section);

    /* ---- State -------------------------------------------------------- */
    var image = null;
    var photos = [];
    var cropCanvas = null;
    var cropContext = null;
    var pan = { x: 0, y: 0 };
    var rotation = 0;
    var busy = false;
    var sheetTimer = 0;
    var seededCustom = false;
    var state = {
      mode: 'preset', unit: 'mm', widthMm: 35, heightMm: 45, dpi: 300, ratio: 35 / 45, locked: true,
      fit: 'crop', format: 'image/jpeg', quality: 0.92
    };

    function preset() {
      for (var i = 0; i < PRESETS.length; i += 1) { if (PRESETS[i].id === country.value) { return PRESETS[i]; } }
      return PRESETS[0];
    }

    function mmToPx300(mm) { return Math.round((mm * 300) / MM_PER_INCH); }

    function presetTarget() {
      var current = preset();
      if (!current.mm && !current.px) {
        return { ok: false, message: 'This authority does not publish dimensions, so no size can be applied. Follow their instructions or use Custom size.' };
      }
      var pxW = current.px ? current.px[0] : mmToPx300(current.mm[0]);
      var pxH = current.px ? current.px[1] : mmToPx300(current.mm[1]);
      return {
        ok: true, pxW: pxW, pxH: pxH,
        mmW: current.mm ? current.mm[0] : null,
        mmH: current.mm ? current.mm[1] : null,
        dpi: current.mm ? pxW / (current.mm[0] / MM_PER_INCH) : 0,
        preset: current
      };
    }

    function customTarget() {
      if (!isFinite(state.dpi) || state.dpi < MIN_DPI || state.dpi > MAX_DPI) {
        return { ok: false, message: 'Choose a DPI between ' + MIN_DPI + ' and ' + MAX_DPI + '.' };
      }
      var mmW = state.widthMm;
      var mmH = state.heightMm;
      if (!(mmW > 0) || !(mmH > 0)) {
        return { ok: false, message: 'Enter a width and a height greater than zero.' };
      }
      if (mmW < 2 || mmH < 2) {
        return { ok: false, message: 'Both sides must be at least 2 mm (about 0.08 in).' };
      }
      if (mmW > 300 || mmH > 300) {
        return { ok: false, message: 'Each side must be 300 mm or less, so the result can still be printed and handled safely.' };
      }
      var ratio = mmW / mmH;
      if (ratio < 0.2 || ratio > 5) {
        return { ok: false, message: 'That aspect ratio is too extreme. Keep the longer side at most five times the shorter side.' };
      }
      var pxW = Math.max(1, Math.round((mmW / MM_PER_INCH) * state.dpi));
      var pxH = Math.max(1, Math.round((mmH / MM_PER_INCH) * state.dpi));
      if (pxW < 16 || pxH < 16) {
        return { ok: false, message: 'At ' + Math.round(state.dpi) + ' DPI that size is only ' + pxW + ' × ' + pxH + ' px, which is too small to crop reliably.' };
      }
      if (pxW > MAX_SIDE || pxH > MAX_SIDE || pxW * pxH > MAX_PIXELS) {
        return {
          ok: false,
          message: 'That size needs ' + pxW + ' × ' + pxH + ' px, beyond the ' + MAX_SIDE + ' px / 40 MP browser canvas limit. Lower the DPI or the dimensions.'
        };
      }
      return { ok: true, pxW: pxW, pxH: pxH, mmW: mmW, mmH: mmH, dpi: state.dpi, custom: true };
    }

    function activeTarget() {
      return state.mode === 'custom' ? customTarget() : presetTarget();
    }

    function currentAspect() {
      var target = activeTarget();
      if (target.ok) { return target.pxW / target.pxH; }
      var current = preset();
      if (current.px) { return current.px[0] / current.px[1]; }
      if (current.mm) { return current.mm[0] / current.mm[1]; }
      return 3 / 4;
    }

    /* ---- Crop geometry ------------------------------------------------ */
    function frameSize() {
      var size = cropCanvas ? cropCanvas.width : 560;
      var box = 0.82;
      var width = size * box;
      var height = width / currentAspect();
      if (height > size * box) {
        height = size * box;
        width = height * currentAspect();
      }
      return { x: (size - width) / 2, y: (size - height) / 2, w: width, h: height };
    }

    function sceneScale() {
      if (!image) { return 1; }
      var frame = frameSize();
      var swapped = rotation % 180 !== 0;
      var sourceWidth = swapped ? image.naturalHeight : image.naturalWidth;
      var sourceHeight = swapped ? image.naturalWidth : image.naturalHeight;
      var zoomFactor = zoom.getValue() / 100;
      if (state.mode === 'custom' && state.fit === 'contain') {
        return Math.min(frame.w / sourceWidth, frame.h / sourceHeight) * zoomFactor;
      }
      if (state.mode === 'custom' && state.fit === 'stretch') { return 1; }
      return Math.max(frame.w / sourceWidth, frame.h / sourceHeight) * zoomFactor;
    }

    // The preview and the export share this painter, so the exported pixels are
    // exactly the framed pixels: same pan, zoom, rotation, fit mode and origin.
    function paintScene(context, frame, scale, originX, originY) {
      if (!image) { return; }
      var stretch = state.mode === 'custom' && state.fit === 'stretch';
      var centerX = frame.x + frame.w / 2 + pan.x;
      var centerY = frame.y + frame.h / 2 + pan.y;
      context.save();
      context.translate(originX + (centerX - frame.x) * scale, originY + (centerY - frame.y) * scale);
      if (stretch) {
        context.drawImage(image, (-frame.w * scale) / 2, (-frame.h * scale) / 2, frame.w * scale, frame.h * scale);
      } else {
        context.rotate((rotation * Math.PI) / 180);
        var width = image.naturalWidth * sceneScale() * scale;
        var height = image.naturalHeight * sceneScale() * scale;
        context.drawImage(image, -width / 2, -height / 2, width, height);
      }
      context.restore();
    }

    function drawCrop() {
      if (!cropContext) { return; }
      var frame = frameSize();
      cropContext.clearRect(0, 0, cropCanvas.width, cropCanvas.height);
      if (image) {
        cropContext.fillStyle = useBackground.checked ? background.value : '#ffffff';
        cropContext.fillRect(frame.x, frame.y, frame.w, frame.h);
        cropContext.save();
        cropContext.beginPath();
        cropContext.rect(frame.x, frame.y, frame.w, frame.h);
        cropContext.clip();
        paintScene(cropContext, frame, 1, frame.x, frame.y);
        cropContext.restore();
      }
      cropContext.save();
      cropContext.fillStyle = 'rgba(28,27,24,.55)';
      cropContext.fillRect(0, 0, cropCanvas.width, frame.y);
      cropContext.fillRect(0, frame.y + frame.h, cropCanvas.width, cropCanvas.height - frame.y - frame.h);
      cropContext.fillRect(0, frame.y, frame.x, frame.h);
      cropContext.fillRect(frame.x + frame.w, frame.y, cropCanvas.width - frame.x - frame.w, frame.h);
      cropContext.strokeStyle = '#1a5f4a';
      cropContext.lineWidth = 2;
      cropContext.strokeRect(frame.x, frame.y, frame.w, frame.h);
      cropContext.setLineDash([6, 4]);
      cropContext.strokeStyle = 'rgba(26,95,74,.55)';
      cropContext.beginPath();
      cropContext.moveTo(frame.x, frame.y + frame.h * 0.12);
      cropContext.lineTo(frame.x + frame.w, frame.y + frame.h * 0.12);
      cropContext.moveTo(frame.x, frame.y + frame.h * 0.88);
      cropContext.lineTo(frame.x + frame.w, frame.y + frame.h * 0.88);
      cropContext.stroke();
      cropContext.restore();
    }

    function buildCanvas(target) {
      if (!image) { throw new Error('Choose a photo first.'); }
      if (!canvasFits(target.pxW, target.pxH)) {
        throw new Error('The output is too large for a browser canvas. Use at most ' + MAX_SIDE + ' px per side.');
      }
      var canvas = document.createElement('canvas');
      canvas.width = target.pxW;
      canvas.height = target.pxH;
      var context = canvas.getContext('2d', { willReadFrequently: replaceBackground.checked });
      var frame = frameSize();
      var scale = target.pxW / frame.w;
      var opaque = state.format !== 'image/png';
      if (useBackground.checked || opaque) {
        context.fillStyle = useBackground.checked ? background.value : '#ffffff';
        context.fillRect(0, 0, canvas.width, canvas.height);
      }
      paintScene(context, frame, scale, 0, 0);
      if (replaceBackground.checked) {
        var frameData = context.getImageData(0, 0, canvas.width, canvas.height);
        var pixels = frameData.data;
        var targetColour = hexToRgb(keyColour.value);
        var fill = hexToRgb(background.value);
        var tolerance = keyTolerance.getValue();
        var limit = tolerance * tolerance;
        for (var pixel = 0; pixel < pixels.length; pixel += 4) {
          var dr = pixels[pixel] - targetColour.r;
          var dg = pixels[pixel + 1] - targetColour.g;
          var db = pixels[pixel + 2] - targetColour.b;
          if (dr * dr + dg * dg + db * db <= limit) {
            pixels[pixel] = fill.r;
            pixels[pixel + 1] = fill.g;
            pixels[pixel + 2] = fill.b;
          }
        }
        context.putImageData(frameData, 0, 0);
      }
      return canvas;
    }

    function buildPhoto(target) {
      var canvas = buildCanvas(target);
      var qualityValue = state.format === 'image/png' ? undefined : state.quality;
      return toBlob(canvas, state.format, qualityValue).then(function (blob) {
        return withDpi(blob, state.format, target.mmW ? target.dpi : 0).then(function (result) {
          return { canvas: canvas, blob: result.blob, dpiEmbedded: result.embedded, target: target };
        });
      });
    }

    function extensionFor(type) {
      if (type === 'image/png') { return 'png'; }
      if (type === 'image/webp') { return 'webp'; }
      return 'jpg';
    }

    function exportName(target) {
      var extension = extensionFor(state.format);
      if (target.custom) {
        return 'custom-' + fmtMm(target.mmW) + 'x' + fmtMm(target.mmH) + 'mm-' + Math.round(target.dpi) + 'dpi.' + extension;
      }
      var current = target.preset;
      var size = current.mm ? current.mm.join('x') + 'mm' : current.px.join('x') + 'px';
      return current.country.toLowerCase().replace(/[^a-z]+/g, '-') + '-' + size + '.' + extension;
    }

    function resolutionWarning(target) {
      if (!image || !cropCanvas || !target.ok) { return ''; }
      if (state.mode === 'custom' && state.fit === 'stretch') { return ''; }
      var frame = frameSize();
      var swapped = rotation % 180 !== 0;
      var sourceWidth = swapped ? image.naturalHeight : image.naturalWidth;
      var available = Math.min(sourceWidth, frame.w / sceneScale());
      if (target.pxW <= available * 1.02) { return ''; }
      var factor = target.pxW / available;
      return 'The source photo provides about ' + Math.round(available) + ' px across this crop, but the output is ' +
        target.pxW + ' px wide (' + (factor > 1.5 ? 'clear upscaling' : 'slight upscaling') + '), so it may look soft when printed.';
    }

    /* ---- Preset facts ------------------------------------------------- */
    function drawPresetFacts() {
      var current = preset();
      var target = presetTarget();
      var rows = [
        ['Country', current.country],
        ['Document', current.doc]
      ];
      if (current.mm) {
        rows.push(['Physical size', current.mm[0] + ' × ' + current.mm[1] + ' mm · ' + (current.mm[0] / current.mm[1]).toFixed(3) + ' ratio']);
      }
      if (current.px) { rows.push(['Output pixels', current.px[0] + ' × ' + current.px[1] + ' px']); }
      if (current.pxNote) { rows.push(['Pixel note', current.pxNote]); }
      if (current.mm && current.px) {
        rows.push(['Print resolution', Math.round(current.px[0] / (current.mm[0] / MM_PER_INCH)) + ' DPI at this pixel count']);
      }
      rows.push(['Background', current.background]);
      if (current.backgroundNote) { rows.push(['Background rule', current.backgroundNote]); }
      rows.push(['Face guidance', current.face]);
      if (current.note) { rows.push(['Important', current.note]); }
      rows.push(['Verified', current.verified]);

      var list = facts(rows);
      var source = el('p', { 'class': 'media-source' });
      source.append(document.createTextNode('Source: '));
      source.appendChild(el('a', {
        href: safeUrl(current.source), target: '_blank', rel: 'noopener noreferrer', text: current.sourceLabel
      }));
      presetFacts.replaceChildren(list, source);
      if (!target.ok) { say(status, target.message, true); }
      updateButtons();
      scheduleSheetPreview();
    }

    /* ---- Custom facts and validation ---------------------------------- */
    function updateButtons() {
      var target = activeTarget();
      addButton.disabled = busy || !image || !target.ok;
      zipButton.disabled = busy || !photos.length;
      sheetButton.disabled = busy || !image || !target.ok || !target.mmW;
    }

    function drawCustomFacts() {
      if (state.mode !== 'custom') { return; }
      var target = customTarget();
      customError.hidden = true;
      if (!target.ok) {
        customError.textContent = target.message;
        customError.hidden = false;
        customFacts.replaceChildren();
        updateButtons();
        drawCrop();
        return;
      }
      var rows = [
        ['Output pixels', target.pxW + ' × ' + target.pxH + ' px'],
        ['Physical size', fmtMm(target.mmW) + ' × ' + fmtMm(target.mmH) + ' mm · ' +
          (target.mmW / MM_PER_INCH).toFixed(2) + ' × ' + (target.mmH / MM_PER_INCH).toFixed(2) + ' in'],
        ['Print resolution', Math.round(target.dpi) + ' DPI'],
        ['Aspect ratio', (target.pxW / target.pxH).toFixed(3) + ' : 1'],
        ['Format', state.format === 'image/png' ? 'PNG (lossless)' : state.format === 'image/webp' ? 'WebP' : 'JPEG'],
        ['Status', 'Custom size — not an official passport specification']
      ];
      if (image) {
        rows.push(['Source resolution', resolutionWarning(target) || 'Enough pixels for this crop']);
      }
      customFacts.replaceChildren(facts(rows));
      updateButtons();
      drawCrop();
      scheduleSheetPreview();
    }

    /* ---- Custom inputs ------------------------------------------------ */
    function displayValue(mm) {
      if (state.unit === 'px') { return String(Math.max(1, Math.round((mm / MM_PER_INCH) * state.dpi))); }
      var value = state.unit === 'in' ? mm / MM_PER_INCH : mm / UNIT_MM[state.unit];
      var decimals = state.unit === 'mm' ? 1 : state.unit === 'cm' ? 2 : 3;
      return String(Number(value.toFixed(decimals)));
    }

    function syncInputs() {
      widthInput.value = displayValue(state.widthMm);
      heightInput.value = displayValue(state.heightMm);
      var step = UNIT_STEP[state.unit];
      var limit = UNIT_LIMIT[state.unit];
      [widthInput, heightInput].forEach(function (input) {
        input.step = step;
        input.max = limit;
        input.setAttribute('aria-label', 'Photo ' + (input === widthInput ? 'width' : 'height') + ' in ' + state.unit);
      });
      ratioNote.textContent = state.locked
        ? 'Ratio locked at ' + state.ratio.toFixed(3) + ' : 1 (width : height).'
        : 'Width and height are independent. Turning the lock on keeps the current ratio.';
    }

    function readInputs(source) {
      var width = Number(widthInput.value);
      var height = Number(heightInput.value);
      var mmW = state.unit === 'px' ? (width / state.dpi) * MM_PER_INCH : width * UNIT_MM[state.unit];
      var mmH = state.unit === 'px' ? (height / state.dpi) * MM_PER_INCH : height * UNIT_MM[state.unit];
      if (state.locked && isFinite(mmW) && isFinite(mmH) && mmH > 0) {
        if (source === 'width') {
          mmH = mmW / state.ratio;
          heightInput.value = displayValue(mmH);
        } else if (source === 'height') {
          mmW = mmH * state.ratio;
          widthInput.value = displayValue(mmW);
        }
      } else if (isFinite(mmW) && isFinite(mmH) && mmH > 0) {
        state.ratio = mmW / mmH;
      }
      state.widthMm = mmW;
      state.heightMm = mmH;
    }

    function applyDpi(next) {
      var previous = state.dpi;
      if (state.unit === 'px' && next !== previous) {
        state.widthMm = (Number(widthInput.value) / next) * MM_PER_INCH;
        state.heightMm = (Number(heightInput.value) / next) * MM_PER_INCH;
      }
      state.dpi = next;
      if (state.mode === 'custom') {
        syncInputs();
        drawCustomFacts();
      }
    }

    function setMode(mode) {
      state.mode = mode;
      presetPanel.hidden = mode !== 'preset';
      customPanel.hidden = mode !== 'custom';
      modeHint.textContent = mode === 'preset'
        ? 'Official sizes with a cited source. Matching a size is never a guarantee of acceptance.'
        : 'Any size you enter. These are your own dimensions, not an official passport standard unless they happen to match one.';
      pan = { x: 0, y: 0 };
      if (mode === 'custom' && !seededCustom) {
        var current = preset();
        if (current.mm) {
          state.widthMm = current.mm[0];
          state.heightMm = current.mm[1];
          state.ratio = current.mm[0] / current.mm[1];
        }
        seededCustom = true;
      }
      if (mode === 'custom') { syncInputs(); drawCustomFacts(); }
      else { drawPresetFacts(); }
      drawCrop();
      scheduleSheetPreview();
      result.hidden = true;
      say(status, image ? 'Adjust the size, then add it to the export.' : 'Choose a photo to start.');
    }

    /* ---- Photo list --------------------------------------------------- */
    function renderPhotos() {
      exportList.replaceChildren();
      photos.forEach(function (photo, index) {
        var thumbnail;
        try { thumbnail = photo.canvas.toDataURL('image/jpeg', 0.6); } catch (error) { thumbnail = ''; }
        var thumb = el('img', { 'class': 'media-thumb', alt: '', src: thumbnail });
        var download = el('button', { type: 'button', text: 'Download', 'aria-label': 'Download ' + photo.name });
        download.addEventListener('click', function () { saveBlob(photo.blob, photo.name); });
        var remove = el('button', { type: 'button', text: 'Remove', 'aria-label': 'Remove ' + photo.name });
        remove.addEventListener('click', function () { photos.splice(index, 1); renderPhotos(); updateButtons(); });
        exportList.appendChild(el('li', {}, [thumb, el('strong', { text: photo.name }), download, remove]));
      });
      updateButtons();
    }

    function addCurrent() {
      var target = activeTarget();
      if (!image) { say(status, 'Choose a photo first.', true); return; }
      if (!target.ok) { say(status, target.message, true); return; }
      if (busy) { return; }
      busy = true;
      updateButtons();
      var label = state.mode === 'custom'
        ? 'Custom ' + fmtMm(target.mmW) + ' × ' + fmtMm(target.mmH) + ' mm'
        : target.preset.country + ' — ' + target.preset.doc;
      say(status, 'Rendering the photo in this browser…');
      buildPhoto(target).then(function (photo) {
        photo.name = exportName(target);
        photo.label = label;
        photos.push(photo);
        renderPhotos();
        var detail = photo.canvas.width + ' × ' + photo.canvas.height + ' px' +
          (target.mmW ? ' · ' + fmtMm(target.mmW) + ' × ' + fmtMm(target.mmH) + ' mm at ' + Math.round(target.dpi) + ' DPI' : '') +
          ' · ' + fmtBytes(photo.blob.size) +
          (photo.dpiEmbedded ? ' · DPI written into the file header' : '');
        offer(result, [{ blob: photo.blob, name: photo.name, label: label, detail: detail }]);
        var warning = resolutionWarning(target);
        say(status, warning || ('Added ' + label + '. It is ready to download.'));
      }).catch(function (error) {
        say(status, error.message, true);
      }).then(function () {
        busy = false;
        updateButtons();
      });
    }

    /* ---- Printable sheet ---------------------------------------------- */
    function sheetPaperMm() {
      if (sheetPaper.value === 'custom') {
        var width = Number(paperW.value);
        var height = Number(paperH.value);
        if (!(width >= 50 && width <= 420 && height >= 50 && height <= 420)) {
          return { ok: false, message: 'Custom paper must be between 50 and 420 mm on each side.' };
        }
        return { ok: true, mm: [width, height] };
      }
      var base = PAPER_MM[sheetPaper.value] || PAPER_MM.a4;
      return { ok: true, mm: [base[0], base[1]] };
    }

    function sheetLayout() {
      var target = activeTarget();
      if (!target.ok) { return { ok: false, message: target.message }; }
      if (!target.mmW || !target.mmH) {
        return { ok: false, message: 'Printable sheets need a physical size. This preset publishes none, so use Custom size instead.' };
      }
      var paper = sheetPaperMm();
      if (!paper.ok) { return paper; }
      // A custom paper size already states its width and height, so its
      // orientation is whatever the user entered. Named papers use the
      // portrait/landscape switch.
      var page = paper.mm.slice();
      if (sheetPaper.value !== 'custom' && sheetOrientation.value === 'landscape') { page = [page[1], page[0]]; }
      var margin = clamp(Number(sheetMargin.value) || 0, 0, 40);
      var gapX = clamp(Number(sheetGapX.value) || 0, 0, 30);
      var gapY = clamp(Number(sheetGapY.value) || 0, 0, 30);
      var usableW = page[0] - margin * 2;
      var usableH = page[1] - margin * 2;
      if (usableW <= 0 || usableH <= 0) {
        return { ok: false, message: 'The margins leave no printable area on this page.' };
      }
      if (usableW < target.mmW || usableH < target.mmH) {
        return {
          ok: false,
          message: 'A ' + fmtMm(target.mmW) + ' × ' + fmtMm(target.mmH) + ' mm photo does not fit on a ' +
            fmtMm(page[0]) + ' × ' + fmtMm(page[1]) + ' mm page with ' + margin +
            ' mm margins. Reduce the margins, choose larger paper, or make the photo smaller. The photo is never shrunk to force a fit.'
        };
      }
      var columns = Math.floor((usableW + gapX) / (target.mmW + gapX));
      var rows = Math.floor((usableH + gapY) / (target.mmH + gapY));
      if (columns < 1 || rows < 1) {
        return { ok: false, message: 'The photo and spacing leave no complete cell on the page.' };
      }
      var requested = clamp(Math.round(Number(sheetCopies.value) || 1), 1, 60);
      var fit = columns * rows;
      return {
        ok: true, target: target, page: page, margin: margin, gapX: gapX, gapY: gapY,
        columns: columns, rows: rows, fit: fit, requested: requested, copies: Math.min(requested, fit)
      };
    }

    function buildSheetCanvas(layout, dpi) {
      var pageW = Math.round((layout.page[0] / MM_PER_INCH) * dpi);
      var pageH = Math.round((layout.page[1] / MM_PER_INCH) * dpi);
      if (!canvasFits(pageW, pageH)) {
        throw new Error('That paper size is too large to render at ' + dpi + ' dpi. Choose a smaller page.');
      }
      var canvas = document.createElement('canvas');
      canvas.width = pageW;
      canvas.height = pageH;
      var context = canvas.getContext('2d');
      context.fillStyle = '#ffffff';
      context.fillRect(0, 0, pageW, pageH);
      var photo = buildCanvas(layout.target);
      var photoW = (layout.target.mmW / MM_PER_INCH) * dpi;
      var photoH = (layout.target.mmH / MM_PER_INCH) * dpi;
      var gapX = (layout.gapX / MM_PER_INCH) * dpi;
      var gapY = (layout.gapY / MM_PER_INCH) * dpi;
      var gridW = layout.columns * photoW + (layout.columns - 1) * gapX;
      var gridH = layout.rows * photoH + (layout.rows - 1) * gapY;
      var startX = (pageW - gridW) / 2;
      var startY = (pageH - gridH) / 2;
      for (var index = 0; index < layout.copies; index += 1) {
        var column = index % layout.columns;
        var row = Math.floor(index / layout.columns);
        var x = startX + column * (photoW + gapX);
        var y = startY + row * (photoH + gapY);
        context.drawImage(photo, x, y, photoW, photoH);
        context.save();
        context.strokeStyle = '#c9c5bb';
        context.lineWidth = 1;
        context.setLineDash([8, 6]);
        context.strokeRect(x - 1, y - 1, photoW + 2, photoH + 2);
        context.restore();
      }
      return canvas;
    }

    function renderSheetPreview() {
      window.clearTimeout(sheetTimer);
      if (!image) { return; }
      var layout = sheetLayout();
      if (!layout.ok) {
        sheetPreview.replaceChildren();
        sheetInfo.classList.add('media-warning');
        sheetInfo.textContent = layout.message;
        return;
      }
      var canvas;
      try { canvas = buildSheetCanvas(layout, 150); } catch (error) {
        sheetPreview.replaceChildren();
        sheetInfo.classList.add('media-warning');
        sheetInfo.textContent = error.message;
        return;
      }
      sheetInfo.classList.remove('media-warning');
      var sheetPixels = Math.round((layout.target.mmW / MM_PER_INCH) * SHEET_DPI);
      var notes = [
        layout.copies + ' of ' + layout.requested + ' copies placed in a ' + layout.columns + ' × ' + layout.rows + ' grid, each at ' +
          fmtMm(layout.target.mmW) + ' × ' + fmtMm(layout.target.mmH) + ' mm (' + sheetPixels + ' px wide at ' + SHEET_DPI +
          ' dpi on the sheet).'
      ];
      if (layout.requested > layout.fit) {
        notes.push('Only ' + layout.fit + ' fit at this size, so the extra copies were left out rather than scaled down.');
      }
      if (layout.target.pxW < sheetPixels * 0.98) {
        notes.push('The exported photo is ' + layout.target.pxW + ' px wide, fewer than the sheet uses, so it may look soft in print.');
      }
      sheetInfo.textContent = notes.join(' ');
      sheetPreview.replaceChildren(canvas);
    }

    function scheduleSheetPreview() {
      if (!image) { return; }
      window.clearTimeout(sheetTimer);
      sheetTimer = window.setTimeout(renderSheetPreview, 220);
    }

    function createSheetPdf() {
      var layout = sheetLayout();
      if (!layout.ok) {
        say(status, layout.message, true);
        sheetInfo.classList.add('media-warning');
        sheetInfo.textContent = layout.message;
        return;
      }
      if (busy) { return; }
      busy = true;
      updateButtons();
      var canvas;
      try { canvas = buildSheetCanvas(layout, SHEET_DPI); } catch (error) {
        busy = false;
        updateButtons();
        say(status, error.message, true);
        return;
      }
      toBlob(canvas, 'image/jpeg', 0.95).then(function (blob) {
        return blob.arrayBuffer().then(function (buffer) {
          var pageWidthPt = (layout.page[0] / MM_PER_INCH) * 72;
          var pageHeightPt = (layout.page[1] / MM_PER_INCH) * 72;
          var pdf = buildPdf([{ data: new Uint8Array(buffer), width: canvas.width, height: canvas.height }], {
            paper: 'custom', size: [pageWidthPt, pageHeightPt], margin: 0, orientation: 'portrait'
          });
          var name = 'photo-sheet-' + fmtMm(layout.page[0]) + 'x' + fmtMm(layout.page[1]) + 'mm.pdf';
          offer(result, [{
            blob: pdf, name: name, label: 'Printable photo sheet',
            detail: layout.copies + ' photos at ' + fmtMm(layout.target.mmW) + ' × ' + fmtMm(layout.target.mmH) + ' mm · ' +
              layout.page[0].toFixed(1) + ' × ' + layout.page[1].toFixed(1) + ' mm page (' +
              pageWidthPt.toFixed(1) + ' × ' + pageHeightPt.toFixed(1) + ' pt) · ' + fmtBytes(pdf.size)
          }]);
          say(status, 'Sheet PDF created with an exact ' + layout.page[0].toFixed(1) + ' × ' + layout.page[1].toFixed(1) + ' mm page.');
        });
      }).catch(function (error) {
        say(status, error.message, true);
      }).then(function () {
        busy = false;
        updateButtons();
      });
    }

    /* ---- Crop stage ---------------------------------------------------- */
    function loadStage() {
      cropCanvas = el('canvas', { 'class': 'media-canvas', tabindex: '0', 'aria-label': 'Crop frame for the ID photo' });
      cropCanvas.width = 560;
      cropCanvas.height = 560;
      cropContext = cropCanvas.getContext('2d');
      stage.replaceChildren(el('div', { 'class': 'media-canvas-wrap' }, [cropCanvas]));
      drawCrop();

      // Pointer dragging has a keyboard equivalent so the crop can be
      // positioned without a mouse.
      cropCanvas.addEventListener('keydown', function (event) {
        var step = event.shiftKey ? 12 : 3;
        var moves = {
          ArrowLeft: [-step, 0], ArrowRight: [step, 0], ArrowUp: [0, -step], ArrowDown: [0, step]
        };
        var move = moves[event.key];
        if (!move) { return; }
        event.preventDefault();
        pan.x += move[0];
        pan.y += move[1];
        drawCrop();
        scheduleSheetPreview();
      });

      dragCanvas(cropCanvas, {
        start: function (event) {
          var rect = cropCanvas.getBoundingClientRect();
          dragState = {
            origin: {
              x: (event.clientX - rect.left) * (cropCanvas.width / rect.width),
              y: (event.clientY - rect.top) * (cropCanvas.height / rect.height)
            },
            start: Object.assign({}, pan)
          };
          return dragState;
        },
        move: function (event, drag) {
          if (!drag) { return; }
          var rect = cropCanvas.getBoundingClientRect();
          var point = {
            x: (event.clientX - rect.left) * (cropCanvas.width / rect.width),
            y: (event.clientY - rect.top) * (cropCanvas.height / rect.height)
          };
          pan.x = drag.start.x + (point.x - drag.origin.x);
          pan.y = drag.start.y + (point.y - drag.origin.y);
          drawCrop();
          scheduleSheetPreview();
        }
      });
    }

    var dragState = null;

    /* ---- Events -------------------------------------------------------- */
    modeGroup.addEventListener('change', function () {
      setMode(modeCustom.checked ? 'custom' : 'preset');
    });

    country.addEventListener('change', function () {
      var current = preset();
      background.value = current.hex || '#ffffff';
      keyColour.value = current.hex || '#ffffff';
      pan = { x: 0, y: 0 };
      drawPresetFacts();
      drawCrop();
      result.hidden = true;
    });

    zoom.querySelector('input[type=range]').addEventListener('input', function () { drawCrop(); scheduleSheetPreview(); });
    zoom.querySelector('input[type=number]').addEventListener('input', function () { drawCrop(); scheduleSheetPreview(); });

    [widthInput, heightInput].forEach(function (input) {
      input.addEventListener('input', function () {
        readInputs(input === widthInput ? 'width' : 'height');
        drawCustomFacts();
        if (state.mode === 'custom') { ratioNote.textContent = state.locked ? 'Ratio locked at ' + state.ratio.toFixed(3) + ' : 1 (width : height).' : 'Width and height are independent.'; }
      });
      input.addEventListener('change', function () {
        if (state.mode === 'custom') { syncInputs(); drawCustomFacts(); }
      });
    });

    unit.addEventListener('change', function () {
      readInputs(null);
      state.unit = unit.value;
      syncInputs();
      drawCustomFacts();
    });

    lockToggle.addEventListener('change', function () {
      state.locked = lockToggle.checked;
      if (state.locked && state.widthMm > 0 && state.heightMm > 0) {
        state.ratio = state.widthMm / state.heightMm;
        syncInputs();
      }
      ratioNote.textContent = state.locked
        ? 'Ratio locked at ' + state.ratio.toFixed(3) + ' : 1 (width : height).'
        : 'Width and height are independent. Turning the lock on keeps the current ratio.';
    });

    dpiSelect.addEventListener('change', function () {
      customDpiField.hidden = dpiSelect.value !== 'custom';
      applyDpi(dpiSelect.value === 'custom' ? Number(customDpiInput.value) : Number(dpiSelect.value));
    });
    customDpiInput.addEventListener('input', function () {
      if (dpiSelect.value === 'custom') { applyDpi(Number(customDpiInput.value)); }
    });

    fitSelect.addEventListener('change', function () {
      state.fit = fitSelect.value;
      fitWarning.hidden = state.fit !== 'stretch';
      rotateLeft.disabled = state.fit === 'stretch';
      rotateRight.disabled = state.fit === 'stretch';
      if (state.fit === 'stretch') { rotation = 0; }
      drawCrop();
      scheduleSheetPreview();
    });

    rotateLeft.addEventListener('click', function () {
      if (state.fit === 'stretch') { return; }
      rotation = (rotation + 270) % 360;
      pan = { x: 0, y: 0 };
      drawCrop();
      scheduleSheetPreview();
    });
    rotateRight.addEventListener('click', function () {
      if (state.fit === 'stretch') { return; }
      rotation = (rotation + 90) % 360;
      pan = { x: 0, y: 0 };
      drawCrop();
      scheduleSheetPreview();
    });
    resetCrop.addEventListener('click', function () {
      pan = { x: 0, y: 0 };
      rotation = 0;
      zoom.setValue(100);
      drawCrop();
      scheduleSheetPreview();
    });

    [background, useBackground].forEach(function (control) {
      control.addEventListener('input', drawCrop);
      control.addEventListener('change', drawCrop);
    });
    [replaceBackground, keyColour].forEach(function (control) {
      control.addEventListener('input', function () { drawCrop(); });
      control.addEventListener('change', function () { drawCrop(); });
    });

    formatSelect.addEventListener('change', function () {
      state.format = formatSelect.value;
      var lossy = state.format !== 'image/png';
      quality.querySelectorAll('input').forEach(function (input) { input.disabled = !lossy; });
      qualityNote.textContent = lossy ? 'JPEG and WebP use this quality; PNG is lossless.' : 'PNG is lossless, so the quality slider does not apply.';
      quality.style.opacity = lossy ? '1' : '.55';
      if (state.mode === 'custom') { drawCustomFacts(); }
    });

    quality.querySelector('input[type=range]').addEventListener('input', function () { state.quality = clamp(quality.getValue() / 100, 0.5, 1); });
    quality.querySelector('input[type=number]').addEventListener('input', function () { state.quality = clamp(quality.getValue() / 100, 0.5, 1); });

    addButton.addEventListener('click', addCurrent);
    zipButton.addEventListener('click', function () {
      if (!photos.length || busy) { return; }
      busy = true;
      updateButtons();
      Promise.all(photos.map(function (photo) {
        return photo.blob.arrayBuffer().then(function (buffer) {
          return { name: photo.name, data: new Uint8Array(buffer) };
        });
      })).then(function (files) {
        var zip = zipStore(files);
        offer(result, [{
          blob: zip, name: 'id-photos.zip',
          label: files.length + ' photo' + (files.length === 1 ? '' : 's') + ' in a ZIP', detail: fmtBytes(zip.size)
        }]);
        say(status, 'ZIP created with ' + files.length + ' file' + (files.length === 1 ? '' : 's') + '.');
      }).catch(function (error) {
        say(status, error.message, true);
      }).then(function () {
        busy = false;
        updateButtons();
      });
    });

    sheetPaper.addEventListener('change', function () {
      customPaperFields.hidden = sheetPaper.value !== 'custom';
      sheetOrientation.disabled = sheetPaper.value === 'custom';
      scheduleSheetPreview();
    });
    sheetOrientation.addEventListener('change', scheduleSheetPreview);
    [paperW, paperH, sheetMargin, sheetGapX, sheetGapY, sheetCopies].forEach(function (input) {
      input.addEventListener('input', scheduleSheetPreview);
      input.addEventListener('change', scheduleSheetPreview);
    });
    sheetButton.addEventListener('click', createSheetPdf);

    /* ---- Load a photo -------------------------------------------------- */
    drop(section, 'id-photo-input', {
      label: 'Choose a portrait photo',
      onFiles: function (files) {
        try {
          var list = checkImages(files, false);
          loadImage(list[0]).then(function (img) {
            image = img;
            photos = [];
            renderPhotos();
            pan = { x: 0, y: 0 };
            rotation = 0;
            zoom.setValue(100);
            loadStage();
            result.hidden = true;
            var target = activeTarget();
            var warning = target.ok ? resolutionWarning(target) : '';
            say(status, warning || 'Position the face in the frame, then add this size to the export.');
            updateButtons();
            renderSheetPreview();
          }).catch(function (error) { say(status, error.message, true); });
        } catch (error) { say(status, error.message, true); }
      }
    });

    /* ---- Initial state ------------------------------------------------- */
    drawPresetFacts();
    if (!PRESETS.some(function (entry) { return entry.id === country.value; })) { country.value = PRESETS[0].id; }
    background.value = preset().hex;
    keyColour.value = preset().hex;
    quality.style.opacity = '1';
    if (!webpSupported && state.format === 'image/webp') { state.format = 'image/jpeg'; formatSelect.value = 'image/jpeg'; }
    updateButtons();
  }

  /* ==================================================================
     09 · Before-and-After Comparison Maker
     ================================================================== */
  function comparisonMaker(root) {
    var section = toolView('comparison-maker', 'Before-and-After Maker',
      'Put two images side by side or behind an interactive swipe slider, align them, label them, and export one flattened image.');
    root.appendChild(section);

    var workspace = el('div', { 'class': 'media-workspace' });
    var side = el('div', { 'class': 'media-controls' });
    var status = el('p', { 'class': 'media-status', text: 'Add a before image and an after image.' });
    var layout = select('compare-layout', [['swipe', 'Swipe slider'], ['horizontal', 'Side by side (horizontal)'], ['vertical', 'Stacked (vertical)']]);
    var beforeLabel = el('input', { id: 'compare-before-label', type: 'text', value: 'Before' });
    var afterLabel = el('input', { id: 'compare-after-label', type: 'text', value: 'After' });
    var background = colorInput('compare-bg', '#f6f4ef');
    var gap = sliderPair('Gap (px)', 0, 60, 1, 12);
    var beforeX = numberInput('compare-before-x', 0, -400, 400, 1);
    var beforeY = numberInput('compare-before-y', 0, -400, 400, 1);
    beforeX.setAttribute('aria-label', 'Before image horizontal shift in pixels');
    beforeY.setAttribute('aria-label', 'Before image vertical shift in pixels');
    var beforeZoom = sliderPair('Before zoom (%)', 80, 130, 1, 100);
    var afterX = numberInput('compare-after-x', 0, -400, 400, 1);
    var afterY = numberInput('compare-after-y', 0, -400, 400, 1);
    afterX.setAttribute('aria-label', 'After image horizontal shift in pixels');
    afterY.setAttribute('aria-label', 'After image vertical shift in pixels');
    var afterZoom = sliderPair('After zoom (%)', 80, 130, 1, 100);
    var reveal = el('input', { id: 'compare-reveal', type: 'range', min: '0', max: '100', step: '1', value: '50' });
    reveal.setAttribute('aria-label', 'Swipe reveal position');
    var exportButton = el('button', { type: 'button', text: 'Export flattened PNG' });

    side.append(
      field('Layout', layout),
      el('div', { 'class': 'media-grid' }, [field('Before label', beforeLabel), field('After label', afterLabel)]),
      field('Background', background),
      gap,
      field('Before alignment', el('div', { 'class': 'media-grid' }, [beforeX, beforeY]), 'Shift the before image by pixels.'),
      beforeZoom,
      field('After alignment', el('div', { 'class': 'media-grid' }, [afterX, afterY]), 'Shift the after image by pixels.'),
      afterZoom,
      el('div', { 'class': 'media-toolbar' }, [exportButton]),
      status
    );

    var preview = el('div', {});
    workspace.append(side, preview);
    section.appendChild(workspace);
    var result = resultBox(section);

    var images = { before: null, after: null };
    var files = { before: null, after: null };

    function drawImageInto(context, img, areaWidth, areaHeight, shiftX, shiftY, zoomPercent) {
      var scale = zoomPercent / 100;
      var width = img.naturalWidth * scale;
      var height = img.naturalHeight * scale;
      var x = (areaWidth - width) / 2 + shiftX;
      var y = (areaHeight - height) / 2 + shiftY;
      context.drawImage(img, x, y, width, height);
    }

    function renderSwipe() {
      var frame = el('div', { 'class': 'media-slider' });
      var before = el('img', { 'class': 'slider-before', alt: beforeLabel.value || 'Before', src: images.before.src });
      var after = el('img', { 'class': 'slider-after', alt: afterLabel.value || 'After', src: images.after.src });
      var beforeTag = el('span', { 'class': 'slider-tag slider-tag-before', text: beforeLabel.value || 'Before' });
      var afterTag = el('span', { 'class': 'slider-tag slider-tag-after', text: afterLabel.value || 'After' });
      var handle = el('span', { 'class': 'slider-handle', 'aria-hidden': 'true' });
      frame.append(before, after, beforeTag, afterTag, handle, reveal);
      function sync() {
        var value = Math.max(0, Math.min(100, Number(reveal.value) || 0));
        // The left side of the divider shows the before image, the right side
        // the after image, exactly as the export draws them.
        after.style.clipPath = 'inset(0 0 0 ' + value + '%)';
        handle.style.left = value + '%';
      }
      reveal.addEventListener('input', sync);
      sync();
      return frame;
    }

    function renderPreview() {
      if (!images.before || !images.after) { return; }
      var children = [];
      if (layout.value === 'swipe') {
        children.push(renderSwipe());
      } else {
        var split = el('div', { 'class': 'media-split' });
        var first = el('figure', {}, [el('figcaption', { text: beforeLabel.value || 'Before' }), el('img', { class: 'media-preview', alt: beforeLabel.value || 'Before', src: images.before.src })]);
        var second = el('figure', {}, [el('figcaption', { text: afterLabel.value || 'After' }), el('img', { class: 'media-preview', alt: afterLabel.value || 'After', src: images.after.src })]);
        if (layout.value === 'vertical') {
          split.style.gridTemplateColumns = '1fr';
        }
        split.append(first, second);
        children.push(split);
      }
      children.push(el('p', { 'class': 'media-note', text: 'The preview shows the raw images; the exported PNG applies alignment, zoom, labels and the selected layout.' }));
      preview.replaceChildren.apply(preview, children);
    }

    function load(slot, file) {
      checkImages([file], false);
      var previous = files[slot];
      var url = URL.createObjectURL(file);
      loadImage(file).then(function (img) {
        images[slot] = img;
        files[slot] = { file: file, url: url };
        img.src = url;
        renderPreview();
        // Revoke only once the new preview has replaced the old image, so the
        // browser never loads a URL that has already been released.
        if (previous && previous.url) { URL.revokeObjectURL(previous.url); }
        say(status, slot === 'before' ? 'Before image ready.' : 'After image ready.');
      }).catch(function (error) { say(status, error.message, true); });
    }

    drop(section, 'compare-before', {
      label: 'Choose the before image',
      onFiles: function (list) {
        try { load('before', checkImages(list, false)[0]); say(status, 'Before image loaded.'); }
        catch (error) { say(status, error.message, true); }
      }
    });
    drop(section, 'compare-after', {
      label: 'Choose the after image',
      onFiles: function (list) {
        try { load('after', checkImages(list, false)[0]); say(status, 'After image loaded.'); }
        catch (error) { say(status, error.message, true); }
      }
    });

    [beforeLabel, afterLabel, background, beforeX, beforeY, afterX, afterY].forEach(function (control) {
      control.addEventListener('input', renderPreview);
    });
    [beforeZoom, afterZoom, gap].forEach(function (control) {
      var input = control.querySelector('input[type=range]');
      if (input) { input.addEventListener('input', renderPreview); }
    });

    exportButton.addEventListener('click', function () {
      if (!images.before || !images.after) { say(status, 'Add both images first.', true); return; }
      var maxWidth = Math.min(2000, Math.max(images.before.naturalWidth, images.after.naturalWidth));
      var labelHeight = Math.round(maxWidth * 0.06);
      var pad = Math.round(maxWidth * 0.03);
      var gapPixels = gap.getValue();
      var canvas = document.createElement('canvas');
      var context;

      function labelArea(width, height) {
        context.fillStyle = background.value;
        context.fillRect(0, 0, width, height);
        context.fillStyle = '#1c1b18';
        context.font = '600 ' + Math.round(labelHeight * 0.5) + 'px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif';
        context.textBaseline = 'middle';
      }

      if (layout.value === 'swipe') {
        canvas.width = maxWidth;
        canvas.height = Math.round(maxWidth * 0.12) + Math.round(maxWidth * (images.before.naturalHeight / images.before.naturalWidth)) + pad;
        context = canvas.getContext('2d');
        labelArea(canvas.width, canvas.height);
        context.textAlign = 'left';
        context.fillText(beforeLabel.value || 'Before', pad, labelHeight * 0.6);
        context.textAlign = 'right';
        context.fillText(afterLabel.value || 'After', canvas.width - pad, labelHeight * 0.6);
        var areaHeight = canvas.height - Math.round(maxWidth * 0.12) - pad;
        var splitPoint = Math.round(canvas.width * (Number(reveal.value) / 100));
        context.save();
        context.beginPath();
        context.rect(0, Math.round(maxWidth * 0.12), splitPoint, areaHeight);
        context.clip();
        drawImageInto(context, images.before, canvas.width, areaHeight, Number(beforeX.value) * (canvas.width / maxWidth), Math.round(maxWidth * 0.12) + Number(beforeY.value), beforeZoom.getValue());
        context.restore();
        context.save();
        context.beginPath();
        context.rect(splitPoint, Math.round(maxWidth * 0.12), canvas.width - splitPoint, areaHeight);
        context.clip();
        drawImageInto(context, images.after, canvas.width, areaHeight, Number(afterX.value) * (canvas.width / maxWidth), Math.round(maxWidth * 0.12) + Number(afterY.value), afterZoom.getValue());
        context.restore();
        context.fillStyle = '#ffffff';
        context.fillRect(splitPoint - 2, Math.round(maxWidth * 0.12), 4, areaHeight);
      } else if (layout.value === 'horizontal') {
        var half = Math.round((maxWidth - gapPixels) / 2);
        canvas.width = maxWidth;
        canvas.height = labelHeight + Math.round(half * Math.max(images.before.naturalHeight / images.before.naturalWidth, images.after.naturalHeight / images.after.naturalWidth)) + pad * 2;
        context = canvas.getContext('2d');
        labelArea(canvas.width, canvas.height);
        var area = canvas.height - labelHeight - pad * 2;
        context.textAlign = 'center';
        context.fillText(beforeLabel.value || 'Before', half / 2, labelHeight * 0.6);
        context.fillText(afterLabel.value || 'After', half + gapPixels + half / 2, labelHeight * 0.6);
        context.save();
        context.beginPath();
        context.rect(0, labelHeight, half, area);
        context.clip();
        drawImageInto(context, images.before, half, area, Number(beforeX.value) * (half / maxWidth), labelHeight + Number(beforeY.value), beforeZoom.getValue());
        context.restore();
        context.save();
        context.beginPath();
        context.rect(half + gapPixels, labelHeight, half, area);
        context.clip();
        drawImageInto(context, images.after, half, area, Number(afterX.value) * (half / maxWidth), labelHeight + Number(afterY.value), afterZoom.getValue());
        context.restore();
      } else {
        canvas.width = maxWidth;
        var single = Math.round((maxWidth - gapPixels) / 1);
        var tall = Math.round(single * 0.6);
        canvas.height = labelHeight * 2 + tall * 2 + gapPixels + pad * 2;
        context = canvas.getContext('2d');
        labelArea(canvas.width, canvas.height);
        context.textAlign = 'center';
        context.fillText(beforeLabel.value || 'Before', canvas.width / 2, labelHeight * 0.6);
        context.fillText(afterLabel.value || 'After', canvas.width / 2, labelHeight * 1.6 + tall + gapPixels);
        context.save();
        context.beginPath();
        context.rect(0, labelHeight, canvas.width, tall);
        context.clip();
        drawImageInto(context, images.before, canvas.width, tall, Number(beforeX.value) * (canvas.width / maxWidth), labelHeight + Number(beforeY.value), beforeZoom.getValue());
        context.restore();
        context.save();
        context.beginPath();
        context.rect(0, labelHeight * 2 + tall + gapPixels, canvas.width, tall);
        context.clip();
        drawImageInto(context, images.after, canvas.width, tall, Number(afterX.value) * (canvas.width / maxWidth), labelHeight * 2 + tall + gapPixels + Number(afterY.value), afterZoom.getValue());
        context.restore();
      }

      toBlob(canvas, 'image/png').then(function (blob) {
        offer(result, [{
          blob: blob, name: 'comparison.png', label: 'Flattened comparison',
          detail: layout.options[layout.selectedIndex].text + ' · ' + canvas.width + ' × ' + canvas.height + ' · ' + fmtBytes(blob.size)
        }]);
        say(status, 'Comparison flattened into one PNG.');
      }).catch(function (error) { say(status, error.message, true); });
    });

  }

  /* ==================================================================
     10 · Document Scanner
     ================================================================== */
  function homography(from, to) {
    var matrix = [];
    var vector = [];
    for (var i = 0; i < 4; i += 1) {
      var x = from[i][0], y = from[i][1], u = to[i][0], v = to[i][1];
      matrix.push([x, y, 1, 0, 0, 0, -u * x, -u * y]); vector.push(u);
      matrix.push([0, 0, 0, x, y, 1, -v * x, -v * y]); vector.push(v);
    }
    for (var column = 0; column < 8; column += 1) {
      var pivot = column;
      for (var row = column + 1; row < 8; row += 1) {
        if (Math.abs(matrix[row][column]) > Math.abs(matrix[pivot][column])) { pivot = row; }
      }
      if (Math.abs(matrix[pivot][column]) < 1e-9) { return [1, 0, 0, 0, 1, 0, 0, 0]; }
      var swap = matrix[column]; matrix[column] = matrix[pivot]; matrix[pivot] = swap;
      var valueSwap = vector[column]; vector[column] = vector[pivot]; vector[pivot] = valueSwap;
      var divisor = matrix[column][column];
      for (var c = column; c < 8; c += 1) { matrix[column][c] /= divisor; }
      vector[column] /= divisor;
      for (var r = 0; r < 8; r += 1) {
        if (r === column) { continue; }
        var factor = matrix[r][column];
        if (!factor) { continue; }
        for (var k = column; k < 8; k += 1) { matrix[r][k] -= factor * matrix[column][k]; }
        vector[r] -= factor * vector[column];
      }
    }
    return vector;
  }

  function warpPerspective(source, corners, outWidth, outHeight) {
    var sourceCanvas = document.createElement('canvas');
    sourceCanvas.width = source.naturalWidth;
    sourceCanvas.height = source.naturalHeight;
    var sourceContext = sourceCanvas.getContext('2d', { willReadFrequently: true });
    sourceContext.drawImage(source, 0, 0);
    var sourceData = sourceContext.getImageData(0, 0, sourceCanvas.width, sourceCanvas.height).data;
    var width = sourceCanvas.width;
    var height = sourceCanvas.height;
    var target = document.createElement('canvas');
    target.width = outWidth;
    target.height = outHeight;
    var targetContext = target.getContext('2d');
    var output = targetContext.createImageData(outWidth, outHeight);
    var transform = homography([[0, 0], [outWidth, 0], [outWidth, outHeight], [0, outHeight]], corners);
    var data = output.data;
    for (var y = 0; y < outHeight; y += 1) {
      for (var x = 0; x < outWidth; x += 1) {
        var denominator = transform[6] * x + transform[7] * y + 1;
        if (!denominator) { continue; }
        var sx = (transform[0] * x + transform[1] * y + transform[2]) / denominator;
        var sy = (transform[3] * x + transform[4] * y + transform[5]) / denominator;
        if (sx < 0 || sy < 0 || sx >= width - 1 || sy >= height - 1) { continue; }
        var x0 = Math.floor(sx);
        var y0 = Math.floor(sy);
        var fx = sx - x0;
        var fy = sy - y0;
        var offset = (y0 * width + x0) * 4;
        var next = offset + 4;
        var below = offset + width * 4;
        var belowNext = below + 4;
        for (var channel = 0; channel < 3; channel += 1) {
          var top = sourceData[offset + channel] * (1 - fx) + sourceData[next + channel] * fx;
          var bottom = sourceData[below + channel] * (1 - fx) + sourceData[belowNext + channel] * fx;
          data[(y * outWidth + x) * 4 + channel] = top * (1 - fy) + bottom * fy;
        }
        data[(y * outWidth + x) * 4 + 3] = 255;
      }
    }
    targetContext.putImageData(output, 0, 0);
    return target;
  }

  function applyFilters(canvas, options) {
    var context = canvas.getContext('2d', { willReadFrequently: true });
    var frame = context.getImageData(0, 0, canvas.width, canvas.height);
    var data = frame.data;
    var contrast = options.contrast;
    var brightness = options.brightness;
    var factor = (259 * (contrast + 255)) / (255 * (259 - contrast));
    for (var index = 0; index < data.length; index += 4) {
      var red = data[index], green = data[index + 1], blue = data[index + 2];
      red = factor * (red - 128) + 128 + brightness;
      green = factor * (green - 128) + 128 + brightness;
      blue = factor * (blue - 128) + 128 + brightness;
      if (options.grayscale) {
        var grey = 0.299 * red + 0.587 * green + 0.114 * blue;
        red = grey; green = grey; blue = grey;
        if (options.blackAndWhite) {
          grey = grey >= options.threshold ? 255 : 0;
          red = grey; green = grey; blue = grey;
        }
      }
      data[index] = Math.max(0, Math.min(255, red));
      data[index + 1] = Math.max(0, Math.min(255, green));
      data[index + 2] = Math.max(0, Math.min(255, blue));
    }
    context.putImageData(frame, 0, 0);
    return canvas;
  }

  function documentScanner(root) {
    var section = toolView('document-scanner', 'Document Scanner',
      'Straighten photographed documents: drag the four corners, correct perspective, rotate, clean the page and export a multi-page PDF, JPG or PNG.');
    root.appendChild(section);

    var workspace = el('div', { 'class': 'media-workspace' });
    var side = el('div', { 'class': 'media-controls' });
    var status = el('p', { 'class': 'media-status', text: 'Add a photo of a document, then drag the four corners onto its edges.' });

    var pages = [];
    var scans = [];
    var activePage = 0;
    var stageCanvas = null;
    var stageContext = null;
    var cornerDrag = -1;

    var grayscale = el('input', { id: 'scan-grey', type: 'checkbox' });
    grayscale.checked = true;
    var blackAndWhite = el('input', { id: 'scan-bw', type: 'checkbox' });
    var threshold = sliderPair('Black & white threshold', 0, 255, 1, 150);
    var brightness = sliderPair('Brightness', -100, 100, 1, 8);
    var contrast = sliderPair('Contrast', -100, 100, 1, 14);

    var rotateButton = el('button', { type: 'button', 'class': 'secondary', text: 'Rotate 90°' });
    var autoButton = el('button', { type: 'button', 'class': 'secondary', text: 'Auto-suggest corners' });
    var resetButton = el('button', { type: 'button', 'class': 'secondary', text: 'Reset corners' });
    var scanButton = el('button', { type: 'button', text: 'Correct this page' });
    var exportPdf = el('button', { type: 'button', text: 'Export PDF' });
    var exportJpg = el('button', { type: 'button', 'class': 'secondary', text: 'Export JPG' });
    var exportPng = el('button', { type: 'button', 'class': 'secondary', text: 'Export PNG' });

    side.append(
      el('div', { 'class': 'media-toolbar' }, [rotateButton, autoButton, resetButton]),
      field('Greyscale', grayscale),
      field('Pure black & white', blackAndWhite, 'A fixed threshold, not adaptive OCR-style cleanup.'),
      threshold,
      brightness,
      contrast,
      el('div', { 'class': 'media-toolbar' }, [scanButton]),
      el('div', { 'class': 'media-toolbar' }, [exportPdf, exportJpg, exportPng]),
      el('p', { 'class': 'media-note', text: 'No OCR is performed. Corner detection is a brightness-based suggestion only and usually needs manual adjustment.' }),
      status
    );

    var pageList = el('ol', { 'class': 'media-list', 'aria-label': 'Document pages' });
    var scanList = el('ol', { 'class': 'media-list', 'aria-label': 'Corrected pages' });
    var stage = el('div', { 'class': 'media-sheet' });
    var right = el('div', {}, [
      stage,
      el('h2', { text: 'Pages to scan' }),
      pageList,
      el('h2', { text: 'Corrected pages' }),
      scanList
    ]);
    workspace.append(side, right);
    section.appendChild(workspace);
    var result = resultBox(section);

    function currentPage() { return pages[activePage]; }

    function drawStage() {
      if (!stageCanvas || !currentPage()) { return; }
      var page = currentPage();
      stageContext.clearRect(0, 0, stageCanvas.width, stageCanvas.height);
      stageContext.drawImage(page.img, 0, 0, stageCanvas.width, stageCanvas.height);
      var corners = page.corners.map(function (point) {
        return { x: point.x * stageCanvas.width, y: point.y * stageCanvas.height };
      });
      stageContext.save();
      stageContext.beginPath();
      stageContext.moveTo(corners[0].x, corners[0].y);
      for (var i = 1; i < 4; i += 1) { stageContext.lineTo(corners[i].x, corners[i].y); }
      stageContext.closePath();
      stageContext.fillStyle = 'rgba(26,95,74,.10)';
      stageContext.fill();
      stageContext.strokeStyle = '#1a5f4a';
      stageContext.lineWidth = 2;
      stageContext.stroke();
      corners.forEach(function (point) {
        stageContext.beginPath();
        stageContext.arc(point.x, point.y, 9, 0, Math.PI * 2);
        stageContext.fillStyle = '#ffffff';
        stageContext.fill();
        stageContext.lineWidth = 2;
        stageContext.stroke();
      });
      stageContext.restore();
    }

    function renderPages() {
      pageList.replaceChildren();
      pages.forEach(function (page, index) {
        var button = el('button', { type: 'button', text: index === activePage ? 'Editing' : 'Edit', 'aria-label': 'Edit page ' + (index + 1) });
        button.addEventListener('click', function () { activePage = index; renderPages(); drawStage(); });
        var remove = el('button', { type: 'button', text: 'Remove', 'aria-label': 'Remove page ' + (index + 1) });
        remove.addEventListener('click', function () {
          var removed = pages.splice(index, 1)[0];
          if (removed && removed.url) { URL.revokeObjectURL(removed.url); }
          activePage = Math.max(0, Math.min(activePage, pages.length - 1));
          renderPages();
          setupStage();
        });
        pageList.appendChild(el('li', {}, [
          el('img', { 'class': 'media-thumb', alt: '', src: page.url }),
          el('strong', { text: 'Page ' + (index + 1) }),
          button, remove
        ]));
      });
      if (stageContext) { drawStage(); }
    }

    function renderScans() {
      scanList.replaceChildren();
      scans.forEach(function (scan, index) {
        var up = el('button', { type: 'button', text: '↑', 'aria-label': 'Move corrected page ' + (index + 1) + ' up' });
        var down = el('button', { type: 'button', text: '↓', 'aria-label': 'Move corrected page ' + (index + 1) + ' down' });
        var remove = el('button', { type: 'button', text: 'Remove', 'aria-label': 'Remove corrected page ' + (index + 1) });
        up.disabled = index === 0;
        down.disabled = index === scans.length - 1;
        up.addEventListener('click', function () { var item = scans.splice(index, 1)[0]; scans.splice(index - 1, 0, item); renderScans(); });
        down.addEventListener('click', function () { var item = scans.splice(index, 1)[0]; scans.splice(index + 1, 0, item); renderScans(); });
        remove.addEventListener('click', function () {
          var removed = scans.splice(index, 1)[0];
          if (removed && removed.preview) { URL.revokeObjectURL(removed.preview); }
          renderScans();
        });
        scanList.appendChild(el('li', {}, [
          el('img', { 'class': 'media-thumb', alt: '', src: scan.preview }),
          el('strong', { text: 'Corrected ' + (index + 1) + ' · ' + scan.width + ' × ' + scan.height }),
          up, down, remove
        ]));
      });
    }

    function setupStage() {
      var page = currentPage();
      if (!page) {
        stage.replaceChildren(el('p', { 'class': 'media-note', text: 'Add a document photo to begin.' }));
        return;
      }
      stageCanvas = el('canvas', { 'class': 'media-canvas', tabindex: '0', 'aria-label': 'Document with adjustable corners' });
      stageCanvas.width = 620;
      stageCanvas.height = 620;
      stageContext = stageCanvas.getContext('2d');
      stage.replaceChildren(
        el('div', { 'class': 'media-canvas-wrap' }, [stageCanvas]),
        el('p', { 'class': 'media-stage-label', text: 'Drag each corner onto the document edge.' })
      );
      drawStage();

      dragCanvas(stageCanvas, {
        start: function (event) {
          var rect = stageCanvas.getBoundingClientRect();
          var x = (event.clientX - rect.left) / rect.width;
          var y = (event.clientY - rect.top) / rect.height;
          var best = -1;
          var distance = 0.12;
          currentPage().corners.forEach(function (point, index) {
            var d = Math.hypot(point.x - x, point.y - y);
            if (d < distance) { distance = d; best = index; }
          });
          cornerDrag = best;
          return best;
        },
        move: function (event, index) {
          if (index < 0) { return; }
          var rect = stageCanvas.getBoundingClientRect();
          var x = Math.max(0, Math.min(1, (event.clientX - rect.left) / rect.width));
          var y = Math.max(0, Math.min(1, (event.clientY - rect.top) / rect.height));
          currentPage().corners[index] = { x: x, y: y };
          drawStage();
        }
      });
    }

    function autoSuggest() {
      var page = currentPage();
      if (!page) { return; }
      var canvas = document.createElement('canvas');
      canvas.width = page.img.naturalWidth;
      canvas.height = page.img.naturalHeight;
      var context = canvas.getContext('2d', { willReadFrequently: true });
      context.drawImage(page.img, 0, 0);
      var frame = context.getImageData(0, 0, canvas.width, canvas.height);
      var data = frame.data;
      var step = Math.max(1, Math.floor(Math.min(canvas.width, canvas.height) / 260));
      var samples = [];
      for (var y = 0; y < canvas.height; y += step) {
        for (var x = 0; x < canvas.width; x += step) {
          var offset = (y * canvas.width + x) * 4;
          samples.push(0.299 * data[offset] + 0.587 * data[offset + 1] + 0.114 * data[offset + 2]);
        }
      }
      var edges = samples.slice().sort(function (a, b) { return a - b; });
      var low = edges[Math.floor(edges.length * 0.08)];
      var high = edges[Math.floor(edges.length * 0.92)];
      var thresholdValue = (low + high) / 2;
      var minX = canvas.width, minY = canvas.height, maxX = 0, maxY = 0, found = 0;
      for (var sy = 0; sy < canvas.height; sy += step) {
        for (var sx = 0; sx < canvas.width; sx += step) {
          var position = (sy * canvas.width + sx) * 4;
          var value = 0.299 * data[position] + 0.587 * data[position + 1] + 0.114 * data[position + 2];
          if (value < thresholdValue) { continue; }
          found += 1;
          if (sx < minX) { minX = sx; }
          if (sx > maxX) { maxX = sx; }
          if (sy < minY) { minY = sy; }
          if (sy > maxY) { maxY = sy; }
        }
      }
      if (found < 20 || maxX - minX < canvas.width * 0.2 || maxY - minY < canvas.height * 0.2) {
        say(status, 'The brightness suggestion found no clear bright page; adjust the corners by hand.', true);
        return;
      }
      page.corners = [
        { x: minX / canvas.width, y: minY / canvas.height },
        { x: maxX / canvas.width, y: minY / canvas.height },
        { x: maxX / canvas.width, y: maxY / canvas.height },
        { x: minX / canvas.width, y: maxY / canvas.height }
      ];
      drawStage();
      say(status, 'Rough corner suggestion applied from brightness; adjust the corners for a real correction.');
    }

    function scanPage() {
      var page = currentPage();
      if (!page) { say(status, 'Add a document photo first.', true); return; }
      var sourceWidth = page.img.naturalWidth;
      var sourceHeight = page.img.naturalHeight;
      var topEdge = Math.hypot((page.corners[1].x - page.corners[0].x) * sourceWidth, (page.corners[1].y - page.corners[0].y) * sourceHeight);
      var bottomEdge = Math.hypot((page.corners[2].x - page.corners[3].x) * sourceWidth, (page.corners[2].y - page.corners[3].y) * sourceHeight);
      var leftEdge = Math.hypot((page.corners[3].x - page.corners[0].x) * sourceWidth, (page.corners[3].y - page.corners[0].y) * sourceHeight);
      var rightEdge = Math.hypot((page.corners[2].x - page.corners[1].x) * sourceWidth, (page.corners[2].y - page.corners[1].y) * sourceHeight);
      var outWidth = Math.max(64, Math.round((topEdge + bottomEdge) / 2));
      var outHeight = Math.max(64, Math.round((leftEdge + rightEdge) / 2));
      var area = outWidth * outHeight;
      var limit = 2400000;
      if (area > limit) {
        var scale = Math.sqrt(limit / area);
        outWidth = Math.max(64, Math.round(outWidth * scale));
        outHeight = Math.max(64, Math.round(outHeight * scale));
      }
      var corners = page.corners.map(function (point) { return [point.x * sourceWidth, point.y * sourceHeight]; });
      say(status, 'Correcting perspective to ' + outWidth + ' × ' + outHeight + '…');
      var warped = warpPerspective(page.img, corners, outWidth, outHeight);
      applyFilters(warped, {
        grayscale: grayscale.checked,
        blackAndWhite: blackAndWhite.checked,
        threshold: threshold.getValue(),
        brightness: brightness.getValue(),
        contrast: contrast.getValue()
      });
      warped.toBlob(function (blob) {
        if (!blob) { say(status, 'This browser could not encode the corrected page.', true); return; }
        scans.push({
          blob: blob,
          width: warped.width,
          height: warped.height,
          preview: URL.createObjectURL(blob)
        });
        renderScans();
        say(status, 'Corrected page added. Export when every page is ready.');
      }, 'image/jpeg', 0.92);
    }

    rotateButton.addEventListener('click', function () {
      var page = currentPage();
      if (!page) { return; }
      var canvas = document.createElement('canvas');
      canvas.width = page.img.naturalHeight;
      canvas.height = page.img.naturalWidth;
      var context = canvas.getContext('2d');
      context.translate(canvas.width / 2, canvas.height / 2);
      context.rotate(Math.PI / 2);
      context.drawImage(page.img, -page.img.naturalWidth / 2, -page.img.naturalHeight / 2);
      var image = new Image();
      image.onload = function () {
        page.img = image;
        page.corners = [{ x: 0, y: 0 }, { x: 1, y: 0 }, { x: 1, y: 1 }, { x: 0, y: 1 }];
        setupStage();
        renderPages();
      };
      image.src = canvas.toDataURL('image/jpeg', 0.95);
      say(status, 'Page rotated 90°.');
    });

    autoButton.addEventListener('click', autoSuggest);
    resetButton.addEventListener('click', function () {
      var page = currentPage();
      if (!page) { return; }
      page.corners = [{ x: 0, y: 0 }, { x: 1, y: 0 }, { x: 1, y: 1 }, { x: 0, y: 1 }];
      drawStage();
    });
    scanButton.addEventListener('click', scanPage);

    function exportPages(kind) {
      if (!scans.length) { say(status, 'Correct at least one page first.', true); return; }
      if (kind === 'pdf') {
        var pagesForPdf = [];
        var chain = Promise.resolve();
        scans.forEach(function (scan) {
          chain = chain.then(function () {
            return scan.blob.arrayBuffer().then(function (buffer) {
              pagesForPdf.push({ data: new Uint8Array(buffer), width: scan.width, height: scan.height });
            });
          });
        });
        chain.then(function () {
          var pdf = buildPdf(pagesForPdf, { paper: 'a4', margin: 24, orientation: 'portrait' });
          offer(result, [{ blob: pdf, name: 'scanned-document.pdf', label: 'Scanned document PDF', detail: pagesForPdf.length + ' page' + (pagesForPdf.length === 1 ? '' : 's') + ' · ' + fmtBytes(pdf.size) }]);
          say(status, 'PDF created from ' + pagesForPdf.length + ' corrected page' + (pagesForPdf.length === 1 ? '' : 's') + '.');
        }).catch(function (error) { say(status, error.message, true); });
        return;
      }
      var type = kind === 'png' ? 'image/png' : 'image/jpeg';
      var extension = kind === 'png' ? 'png' : 'jpg';
      var chainOfFiles = Promise.resolve();
      var files = [];
      scans.forEach(function (scan, index) {
        chainOfFiles = chainOfFiles.then(function () {
          return scan.blob.arrayBuffer().then(function (buffer) {
            files.push({ name: 'page-' + (index + 1) + '.' + extension, data: new Uint8Array(buffer) });
          });
        });
      });
      chainOfFiles.then(function () {
        if (files.length === 1) {
          saveBlob(new Blob([files[0].data], { type: type }), files[0].name);
          say(status, 'Downloaded one page.');
          return;
        }
        var zip = zipStore(files);
        offer(result, [{ blob: zip, name: 'scanned-pages.zip', label: files.length + ' pages in a ZIP', detail: fmtBytes(zip.size) + ' · ' + extension.toUpperCase() }]);
        say(status, 'ZIP created with ' + files.length + ' pages.');
      }).catch(function (error) { say(status, error.message, true); });
    }

    exportPdf.addEventListener('click', function () { exportPages('pdf'); });
    exportJpg.addEventListener('click', function () { exportPages('jpg'); });
    exportPng.addEventListener('click', function () { exportPages('png'); });

    drop(section, 'scan-input', {
      multiple: true,
      label: 'Add document photos',
      onFiles: function (list) {
        try {
          var accepted = checkImages(list, true);
          accepted.forEach(function (file) {
            loadImage(file).then(function (img) {
              pages.push({
                img: img,
                url: URL.createObjectURL(file),
                corners: [{ x: 0, y: 0 }, { x: 1, y: 0 }, { x: 1, y: 1 }, { x: 0, y: 1 }]
              });
              activePage = pages.length - 1;
              renderPages();
              setupStage();
              say(status, pages.length + ' page' + (pages.length === 1 ? '' : 's') + ' loaded. Drag the corners onto the document edges.');
            }).catch(function (error) { say(status, error.message, true); });
          });
        } catch (error) { say(status, error.message, true); }
      }
    });

    setupStage();
    renderScans();
  }

  MT.addTool(blurTool);
  MT.addTool(screenshotCleaner);
  MT.addTool(idPhotoMaker);
  MT.addTool(comparisonMaker);
  MT.addTool(documentScanner);
})();
