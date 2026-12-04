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
      'Crop a photo to verified country sizes, replace the background behind it, export several sizes, a ZIP, and printable A4 or 4 × 6 in sheets.');
    root.appendChild(section);

    var workspace = el('div', { 'class': 'media-workspace' });
    var side = el('div', { 'class': 'media-controls' });
    var status = el('p', { 'class': 'media-status', text: 'Choose a photo and a country preset to start.' });

    var options = [];
    PRESETS.forEach(function (preset) {
      var label = preset.country + ' — ' + preset.doc + (preset.mm ? ' · ' + preset.mm[0] + ' × ' + preset.mm[1] + ' mm' : ' · size not published');
      options.push([preset.id, label, Boolean(preset.missing || (!preset.mm && !preset.px))]);
    });
    var country = el('select', { id: 'id-preset' });
    options.forEach(function (entry) {
      var option = el('option', { value: entry[0], text: entry[1] });
      if (entry[2]) { option.disabled = true; option.text = entry[1] + ' — no preset'; }
      country.appendChild(option);
    });

    var presetFacts = el('div', {});
    var zoom = sliderPair('Zoom (%)', 50, 400, 5, 100);
    var background = colorInput('id-background', '#ffffff');
    var useBackground = el('input', { id: 'id-use-background', type: 'checkbox' });
    useBackground.checked = true;
    var replaceBackground = el('input', { id: 'id-replace-bg', type: 'checkbox' });
    var keyColour = colorInput('id-key-colour', '#ffffff');
    var keyTolerance = sliderPair('Colour tolerance', 0, 150, 5, 45);
    var addButton = el('button', { type: 'button', text: 'Add this size to the export' });
    var zipButton = el('button', { type: 'button', 'class': 'secondary', text: 'Download all as ZIP' });
    var sheetKind = select('id-sheet', [['a4', 'A4 sheet (210 × 297 mm)'], ['4x6', '4 × 6 in sheet (152.4 × 101.6 mm)']]);
    var sheetCopies = numberInput('id-copies', 4, 1, 24, 1);
    var sheetFormat = select('id-sheet-format', [['pdf', 'PDF sheet'], ['png', 'PNG sheet']]);
    var sheetButton = el('button', { type: 'button', text: 'Create printable sheet' });

    side.append(
      field('Country and document', country),
      presetFacts,
      zoom,
      el('div', { 'class': 'media-grid' }, [
        field('Background fill', background),
        field('Use this background', useBackground, 'Fills the gaps behind the crop.')
      ]),
      field('Replace a plain background', replaceBackground, 'Colour-key replacement for uniform studio backgrounds. It is not an AI cut-out and will not isolate a busy scene.'),
      el('div', { 'class': 'media-grid' }, [
        field('Colour to replace', keyColour),
        keyTolerance
      ]),
      el('div', { 'class': 'media-toolbar' }, [addButton, zipButton]),
      field('Printable sheet', sheetKind),
      el('div', { 'class': 'media-grid' }, [
        field('Copies on the sheet', sheetCopies),
        field('Sheet format', sheetFormat)
      ]),
      el('div', { 'class': 'media-toolbar' }, [sheetButton]),
      status
    );

    var stage = el('div', { 'class': 'media-sheet' });
    var exportList = el('ol', { 'class': 'media-list', 'aria-label': 'Photos ready to download' });
    var stageWrap = el('div', {}, [
      el('p', { 'class': 'media-stage-label', text: 'Drag the photo to position the face inside the frame.' }),
      stage,
      el('h2', { text: 'Photos ready' }),
      exportList,
      el('p', { 'class': 'media-note', text: 'Matching a preset does not guarantee government acceptance. Lighting, shadows, expression and background rules still apply; follow your authority’s guidance.' })
    ]);
    workspace.append(side, stageWrap);
    section.appendChild(workspace);
    var result = resultBox(section);

    var image = null;
    var imageFile = null;
    var photos = [];
    var cropCanvas = null;
    var cropContext = null;
    var pan = { x: 0, y: 0 };
    var dragState = null;

    function preset() {
      for (var i = 0; i < PRESETS.length; i += 1) { if (PRESETS[i].id === country.value) { return PRESETS[i]; } }
      return PRESETS[0];
    }

    function aspect() {
      var current = preset();
      if (current.px) { return current.px[0] / current.px[1]; }
      if (current.mm) { return current.mm[0] / current.mm[1]; }
      return 3 / 4;
    }

    function frameSize() {
      var box = 0.82;
      var width = cropCanvas.width * box;
      var height = width / aspect();
      if (height > cropCanvas.height * box) {
        height = cropCanvas.height * box;
        width = height * aspect();
      }
      return { x: (cropCanvas.width - width) / 2, y: (cropCanvas.height - height) / 2, w: width, h: height };
    }

    function scaleFactor() {
      var frame = frameSize();
      if (!image) { return 1; }
      return Math.max(frame.w / image.naturalWidth, frame.h / image.naturalHeight) * (zoom.getValue() / 100);
    }

    function drawPresetFacts() {
      var current = preset();
      var rows = [
        ['Country', current.country],
        ['Document', current.doc]
      ];
      if (current.mm) { rows.push(['Physical size', current.mm[0] + ' × ' + current.mm[1] + ' mm · ' + (current.mm[0] / current.mm[1]).toFixed(3) + ' ratio']); }
      if (current.px) { rows.push(['Output pixels', current.px[0] + ' × ' + current.px[1] + ' px']); }
      if (current.pxNote) { rows.push(['Pixel note', current.pxNote]); }
      rows.push(['Background', current.background]);
      if (current.backgroundNote) { rows.push(['Background rule', current.backgroundNote]); }
      rows.push(['Face guidance', current.face]);
      if (current.note) { rows.push(['Important', current.note]); }
      rows.push(['Verified', current.verified]);

      var list = facts(rows);
      var source = el('p', { 'class': 'media-source', html: 'Source: <a href="' + current.source + '" rel="noopener noreferrer" target="_blank">' + current.sourceLabel + '</a>' });
      presetFacts.replaceChildren(list, source);
      var usable = Boolean(current.mm || current.px);
      addButton.disabled = !usable;
      sheetButton.disabled = !current.mm;
      zipButton.disabled = !photos.length;
      if (!usable) { say(status, 'This authority does not publish dimensions, so no preset is applied. Follow their instructions.', true); }
    }

    function drawCrop() {
      if (!cropContext) { return; }
      var frame = frameSize();
      var scale = scaleFactor();
      cropContext.clearRect(0, 0, cropCanvas.width, cropCanvas.height);
      if (image) {
        var width = image.naturalWidth * scale;
        var height = image.naturalHeight * scale;
        cropContext.drawImage(image, frame.x + frame.w / 2 - width / 2 + pan.x, frame.y + frame.h / 2 - height / 2 + pan.y, width, height);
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

    function buildPhoto() {
      var current = preset();
      var width = current.px ? current.px[0] : mmToPx(current.mm[0]);
      var height = current.px ? current.px[1] : mmToPx(current.mm[1]);
      var frame = frameSize();
      var scale = scaleFactor();
      var sourceX = (frame.x - (frame.x + frame.w / 2 - (image.naturalWidth * scale) / 2 + pan.x)) / scale;
      var sourceY = (frame.y - (frame.y + frame.h / 2 - (image.naturalHeight * scale) / 2 + pan.y)) / scale;
      var canvas = document.createElement('canvas');
      canvas.width = width;
      canvas.height = height;
      var context = canvas.getContext('2d', { willReadFrequently: true });
      if (useBackground.checked) {
        context.fillStyle = background.value;
        context.fillRect(0, 0, width, height);
      }
      context.drawImage(image, sourceX, sourceY, frame.w / scale, frame.h / scale, 0, 0, width, height);
      if (replaceBackground.checked) {
        var frameData = context.getImageData(0, 0, width, height);
        var pixels = frameData.data;
        var target = hexToRgb(keyColour.value);
        var fill = hexToRgb(background.value);
        var tolerance = keyTolerance.getValue();
        var limit = tolerance * tolerance;
        for (var pixel = 0; pixel < pixels.length; pixel += 4) {
          var dr = pixels[pixel] - target.r;
          var dg = pixels[pixel + 1] - target.g;
          var db = pixels[pixel + 2] - target.b;
          if (dr * dr + dg * dg + db * db <= limit) {
            pixels[pixel] = fill.r;
            pixels[pixel + 1] = fill.g;
            pixels[pixel + 2] = fill.b;
          }
        }
        context.putImageData(frameData, 0, 0);
      }
      return { canvas: canvas, preset: current, width: width, height: height };
    }

    function renderPhotos() {
      exportList.replaceChildren();
      photos.forEach(function (photo, index) {
        var thumb = el('img', { 'class': 'media-thumb', alt: '', src: photo.canvas.toDataURL('image/jpeg', 0.7) });
        var download = el('button', { type: 'button', text: 'Download', 'aria-label': 'Download ' + photo.name });
        download.addEventListener('click', function () {
          toBlob(photo.canvas, 'image/jpeg', 0.94).then(function (blob) { saveBlob(blob, photo.name); });
        });
        var remove = el('button', { type: 'button', text: 'Remove', 'aria-label': 'Remove ' + photo.name });
        remove.addEventListener('click', function () { photos.splice(index, 1); renderPhotos(); });
        exportList.appendChild(el('li', {}, [thumb, el('strong', { text: photo.name }), download, remove]));
      });
      zipButton.disabled = !photos.length;
    }

    country.addEventListener('change', function () {
      var current = preset();
      background.value = current.hex || '#ffffff';
      keyColour.value = current.hex || '#ffffff';
      pan = { x: 0, y: 0 };
      drawPresetFacts();
      drawCrop();
      result.hidden = true;
    });

    zoom.querySelector('input[type=range]').addEventListener('input', drawCrop);
    zoom.querySelector('input[type=number]').addEventListener('input', drawCrop);

    addButton.addEventListener('click', function () {
      if (!image) { say(status, 'Choose a photo first.', true); return; }
      var current = preset();
      if (!current.mm && !current.px) { say(status, 'This authority does not publish a preset.', true); return; }
      var photo = buildPhoto();
      photo.name = current.country.toLowerCase().replace(/[^a-z]+/g, '-') + '-' + (current.mm ? current.mm.join('x') + 'mm' : current.px.join('x') + 'px') + '.jpg';
      photos.push(photo);
      renderPhotos();
      toBlob(photo.canvas, 'image/jpeg', 0.94).then(function (blob) {
        photo.blob = blob;
        offer(result, [{
          blob: blob, name: photo.name, label: current.country + ' — ' + current.doc,
          detail: photo.width + ' × ' + photo.height + ' px' + (current.mm ? ' · ' + (current.mm[0] / 25.4).toFixed(2) + ' × ' + (current.mm[1] / 25.4).toFixed(2) + ' in' : '') + ' · ' + fmtBytes(blob.size)
        }]);
      });
      say(status, 'Added ' + current.doc + '. Generate another preset from the same original if needed.');
    });

    zipButton.addEventListener('click', function () {
      if (!photos.length) { return; }
      var ready = Promise.all(photos.map(function (photo) {
        return toBlob(photo.canvas, 'image/jpeg', 0.94).then(function (blob) {
          return blob.arrayBuffer().then(function (buffer) {
            return { name: photo.name, data: new Uint8Array(buffer) };
          });
        });
      }));
      ready.then(function (files) {
        var zip = zipStore(files);
        offer(result, [{ blob: zip, name: 'passport-photos.zip', label: files.length + ' photo' + (files.length === 1 ? '' : 's') + ' in a ZIP', detail: fmtBytes(zip.size) }]);
        say(status, 'ZIP created with ' + files.length + ' file' + (files.length === 1 ? '' : 's') + '.');
      });
    });

    sheetButton.addEventListener('click', function () {
      if (!photos.length) { say(status, 'Add at least one photo size first.', true); return; }
      var current = preset();
      if (!current.mm) { say(status, 'Printable sheets need a published physical size, which this preset does not have.', true); return; }
      var sheet = sheetKind.value === 'a4' ? { width: mmToPx(210), height: mmToPx(297) } : { width: mmToPx(152.4), height: mmToPx(101.6) };
      var photoWidth = mmToPx(current.mm[0]);
      var photoHeight = mmToPx(current.mm[1]);
      var margin = mmToPx(5);
      var gap = mmToPx(3);
      var columns = Math.max(1, Math.floor((sheet.width - margin * 2 + gap) / (photoWidth + gap)));
      var rows = Math.max(1, Math.floor((sheet.height - margin * 2 + gap) / (photoHeight + gap)));
      var copies = Math.min(Number(sheetCopies.value) || 1, columns * rows);
      var canvas = document.createElement('canvas');
      canvas.width = sheet.width;
      canvas.height = sheet.height;
      var context = canvas.getContext('2d');
      context.fillStyle = '#ffffff';
      context.fillRect(0, 0, canvas.width, canvas.height);
      var startX = (sheet.width - columns * photoWidth - (columns - 1) * gap) / 2;
      var startY = (sheet.height - rows * photoHeight - (rows - 1) * gap) / 2;
      // Use the photo generated for this preset, so the sheet cannot print a
      // different size from the one selected in the form.
      var chosen = null;
      photos.forEach(function (photo) { if (photo.preset && photo.preset.id === current.id) { chosen = photo; } });
      if (!chosen) { chosen = photos[photos.length - 1]; }
      var source = chosen.canvas;
      for (var index = 0; index < copies; index += 1) {
        var column = index % columns;
        var row = Math.floor(index / columns);
        var x = startX + column * (photoWidth + gap);
        var y = startY + row * (photoHeight + gap);
        context.drawImage(source, x, y, photoWidth, photoHeight);
        context.save();
        context.strokeStyle = '#c9c5bb';
        context.lineWidth = 1;
        context.setLineDash([8, 6]);
        context.strokeRect(x - gap / 2, y - gap / 2, photoWidth + gap, photoHeight + gap);
        context.restore();
      }
      var detail = copies + ' cop' + (copies === 1 ? 'y' : 'ies') + ' at ' + current.mm[0] + ' × ' + current.mm[1] + ' mm · ' +
        Math.round(photoWidth / 300 * 25.4) + ' mm wide · 300 dpi · cut guides shown';
      if (sheetFormat.value === 'pdf') {
        toBlob(canvas, 'image/jpeg', 0.94).then(function (blob) {
          return blob.arrayBuffer().then(function (buffer) {
            var width = sheetKind.value === 'a4' ? 595.28 : 432;
            var height = sheetKind.value === 'a4' ? 841.89 : 288;
            var pdf = buildPdf([{ data: new Uint8Array(buffer), width: canvas.width, height: canvas.height }], {
              paper: 'custom', size: [width, height], margin: 0, orientation: 'portrait'
            });
            offer(result, [{ blob: pdf, name: 'photo-sheet.pdf', label: 'Printable photo sheet', detail: detail + ' · PDF page ' + width.toFixed(1) + ' × ' + height.toFixed(1) + ' pt' }]);
            say(status, 'Sheet PDF created.');
          });
        }).catch(function (error) { say(status, error.message, true); });
      } else {
        toBlob(canvas, 'image/png').then(function (blob) {
          offer(result, [{ blob: blob, name: 'photo-sheet.png', label: 'Printable photo sheet', detail: detail + ' · ' + fmtBytes(blob.size) }]);
          say(status, 'Sheet PNG created at 300 dpi.');
        }).catch(function (error) { say(status, error.message, true); });
      }
    });

    function loadPresetStage(img) {
      cropCanvas = el('canvas', { 'class': 'media-canvas', tabindex: '0', 'aria-label': 'Crop frame for the ID photo' });
      cropCanvas.width = 560;
      cropCanvas.height = 560;
      cropContext = cropCanvas.getContext('2d');
      stage.replaceChildren(el('div', { 'class': 'media-canvas-wrap' }, [cropCanvas]));
      pan = { x: 0, y: 0 };
      drawCrop();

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
        move: function (event, state) {
          if (!state) { return; }
          var rect = cropCanvas.getBoundingClientRect();
          var point = {
            x: (event.clientX - rect.left) * (cropCanvas.width / rect.width),
            y: (event.clientY - rect.top) * (cropCanvas.height / rect.height)
          };
          pan.x = state.start.x + (point.x - state.origin.x);
          pan.y = state.start.y + (point.y - state.origin.y);
          drawCrop();
        }
      });
    }

    drop(section, 'id-photo-input', {
      label: 'Choose a portrait photo',
      onFiles: function (files) {
        try {
          var list = checkImages(files, false);
          loadImage(list[0]).then(function (img) {
            image = img;
            imageFile = list[0];
            photos = [];
            renderPhotos();
            loadPresetStage(img);
            result.hidden = true;
            say(status, 'Position the face in the frame, then add this size to the export.');
          }).catch(function (error) { say(status, error.message, true); });
        } catch (error) { say(status, error.message, true); }
      }
    });

    drawPresetFacts();
    if (!PRESETS.some(function (preset) { return preset.id === country.value; })) { country.value = PRESETS[0].id; }
    background.value = preset().hex;
    keyColour.value = preset().hex;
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
