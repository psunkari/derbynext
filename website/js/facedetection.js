// DerbyNext: finds a face in a photo, in the browser, for autocropping head
// shots. A port of DerbyNet's inc/facedetection.inc (a Haar cascade after
// OpenCV's cascadedetect, with data from haarcascade_frontalface_alt2.xml,
// in js/facedetection-alt2.json).
//
//   FaceDetection.detect(image)  ->  Promise of {x, y, width, height} or null
//
// image is anything a canvas can draw: an <img>, a <canvas>, an ImageBitmap.

var FaceDetection = (function() {
  'use strict';

  var MAX_TIME_MS = 6000;
  var SCALE_FACTOR = 1.1;
  var classifier = null;

  function load_classifier() {
    if (!classifier) {
      classifier = fetch('js/facedetection-alt2.json')
        .then(function(response) {
          if (!response.ok) throw new Error('Face detection data is missing');
          return response.json();
        })
        .then(function(data) {
          var dims = data[0];
          return {window_width: dims[0], window_height: dims[1], stages: data.slice(1)};
        });
    }
    return classifier;
  }

  function source_size(image) {
    return {width: image.naturalWidth || image.videoWidth || image.width,
            height: image.naturalHeight || image.videoHeight || image.height};
  }

  // Equalized grayscale of the picture, as width*height values 0..255.
  function grayscale(image, width, height) {
    var canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    var ctx = canvas.getContext('2d', {willReadFrequently: true});
    ctx.drawImage(image, 0, 0, width, height);
    var rgba = ctx.getImageData(0, 0, width, height).data;
    var size = width * height;
    var gray = new Uint8Array(size);
    for (var i = 0; i < size; ++i) {
      // Coefficients from OpenCV's RGB2Gray
      gray[i] = (0.299 * rgba[4 * i] + 0.587 * rgba[4 * i + 1] + 0.114 * rgba[4 * i + 2]) >> 0;
    }
    // Histogram equalization
    var histo = new Float64Array(256);
    for (i = 0; i < size; ++i) histo[gray[i]] += 1;
    var running = 0;
    for (i = 0; i < 256; ++i) {
      running += histo[i];
      histo[i] = ((255 * running) / size) >> 0;
    }
    for (i = 0; i < size; ++i) gray[i] = histo[gray[i]];
    return gray;
  }

  // Summed-area tables of the gray values and their squares, (width+1) x (height+1).
  function integrals(gray, width, height) {
    var stride = width + 1;
    var integral = new Float64Array(stride * (height + 1));
    var integral2 = new Float64Array(stride * (height + 1));
    for (var vert = 0; vert < height; ++vert) {
      var rowtotal = 0, rowtotal2 = 0;
      for (var horiz = 0; horiz < width; ++horiz) {
        integral[horiz + stride * (vert + 1)] = integral[horiz + stride * vert] + rowtotal;
        integral2[horiz + stride * (vert + 1)] = integral2[horiz + stride * vert] + rowtotal2;
        var g = gray[horiz + width * vert];
        rowtotal += g;
        rowtotal2 += g * g;
      }
      integral[width + stride * (vert + 1)] = integral[width + stride * vert] + rowtotal;
      integral2[width + stride * (vert + 1)] = integral2[width + stride * vert] + rowtotal2;
    }
    return {integral: integral, integral2: integral2};
  }

  function detect_at_size(c, image, width, height) {
    var start = Date.now();
    var gray = grayscale(image, width, height);
    var sums = integrals(gray, width, height);
    var integral = sums.integral, integral2 = sums.integral2;
    var stride = width + 1;
    var area_sum = function(table, x, y, w, h) {
      return table[x + stride * y] + table[x + w + stride * (y + h)]
        - table[x + stride * (y + h)] - table[x + w + stride * y];
    };

    var initial_scale = Math.min(width / c.window_width, height / c.window_height);
    for (var factor = initial_scale; factor >= 1.0; factor /= SCALE_FACTOR) {
      if (Date.now() - start > MAX_TIME_MS) break;
      var window_width = (0.5 + factor * c.window_width) >> 0;
      var window_height = (0.5 + factor * c.window_height) >> 0;
      var window_area = window_width * window_height;
      if (window_width > width || window_height > height) continue;
      var step = Math.max(factor, 2) >> 0;
      for (var horiz = 0; horiz < width - window_width; horiz += step) {
        if (Date.now() - start > MAX_TIME_MS) break;
        for (var vert = 0; vert < height - window_height; vert += step) {
          var mean = area_sum(integral, horiz, vert, window_width, window_height) / window_area;
          var norm = Math.sqrt(area_sum(integral2, horiz, vert, window_width, window_height) / window_area - mean * mean);
          if (norm < 1) norm = 1;

          var found = true;
          for (var s = 0; s < c.stages.length; ++s) {
            var stage = c.stages[s];
            var stage_total = 0;
            for (var weak = 1; weak < stage.length; ++weak) {
              var node = stage[weak];
              while (typeof node !== 'number') {
                var feature = node[1];
                var feature_total = 0;
                for (var f = 0; f < feature.length; f += 5) {
                  var x = ((factor * feature[f]) >> 0) + horiz;
                  var y = ((factor * feature[f + 1]) >> 0) + vert;
                  var w = (factor * feature[f + 2]) >> 0;
                  var h = (factor * feature[f + 3]) >> 0;
                  feature_total += area_sum(integral, x, y, w, h) * feature[f + 4];
                }
                node = feature_total / window_area < node[0] * norm ? node[2] : node[3];
              }
              stage_total += node;
            }
            if (stage_total < stage[0]) {
              found = false;
              break;
            }
          }
          if (found) return {x: horiz, y: vert, width: window_width, height: window_height};
        }
      }
    }
    return null;
  }

  // Works on a copy no bigger than 320x240, as DerbyNet did, then scales the
  // face's position back up.
  function detect(image) {
    return load_classifier().then(function(c) {
      var size = source_size(image);
      if (size.width <= 320 && size.height <= 240) return detect_at_size(c, image, size.width, size.height);
      var scale, width, height;
      if (size.width / size.height > 4 / 3) {
        scale = size.width / 320;
        width = 320;
        height = (size.height * 320 / size.width) >> 0;
      } else {
        scale = size.height / 240;
        height = 240;
        width = (size.width * 240 / size.height) >> 0;
      }
      var face = detect_at_size(c, image, width, height);
      if (!face) return null;
      return {x: (face.x * scale) >> 0, y: (face.y * scale) >> 0,
              width: (face.width * scale) >> 0, height: (face.height * scale) >> 0};
    });
  }

  // DerbyNet's widen_and_clip(): grows [v, v + extent) by scale around its
  // middle, then keeps it within [0, max).
  function widen_and_clip(v, extent, scale, max) {
    var original = extent;
    extent = Math.round(extent * scale);
    v = v - Math.round((extent - original) / 2);
    if (v < 0) {
      extent = extent + v;
      v = 0;
    }
    if (v + extent > max) extent = max - v;
    return {v: v, extent: extent};
  }

  // The head-shot crop for a picture: the face widened by 10%, then made 3:4
  // (taller than wide). Promise of {x, y, width, height}, or null if no face.
  function head_shot_crop(image) {
    return detect(image).then(function(face) {
      if (!face) return null;
      var size = source_size(image);
      var across = widen_and_clip(Math.round(face.x), Math.round(face.width), 1.10, size.width);
      var down = widen_and_clip(Math.round(face.y), across.extent, 4 / 3, size.height);
      if (across.extent <= 0 || down.extent <= 0) return null;
      return {x: across.v, y: down.v, width: across.extent, height: down.extent};
    });
  }

  return {detect: detect, head_shot_crop: head_shot_crop};
})();
