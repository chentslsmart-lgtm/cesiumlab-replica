// CesiumLab 复刻版预览页：按 /api/layers 自动加载地形、影像与 3D Tiles
(function () {
  "use strict";

  var statusEl = document.getElementById("status");
  var layersEl = document.getElementById("layers");
  window.__cesiumlab = { ready: false, errors: [], layers: null, viewer: null };

  function setStatus(text, cls) {
    statusEl.textContent = text;
    statusEl.className = cls || "";
  }

  function addLayerRow(kind, name, ok, detail) {
    var li = document.createElement("li");
    if (!ok) li.className = "bad";
    var left = document.createElement("span");
    left.textContent = name;
    var right = document.createElement("span");
    right.className = "tag";
    right.textContent = ok ? kind + (detail ? " · " + detail : "") : "失败";
    li.appendChild(left);
    li.appendChild(right);
    layersEl.appendChild(li);
  }

  function fail(err) {
    var msg = err && err.message ? err.message : String(err);
    window.__cesiumlab.errors.push(msg);
    setStatus("加载出错: " + msg, "error");
  }

  if (!window.Cesium) {
    fail(new Error("CesiumJS 未加载（缺少 ./cesium/Cesium.js）"));
    return;
  }
  var Cesium = window.Cesium;

  var viewer;
  try {
    viewer = new Cesium.Viewer("cesiumContainer", {
      baseLayer: false,
      baseLayerPicker: false,
      geocoder: false,
      homeButton: false,
      sceneModePicker: false,
      navigationHelpButton: false,
      animation: false,
      timeline: false,
      fullscreenButton: false,
      infoBox: false,
      selectionIndicator: false,
      shouldAnimate: true,
    });
  } catch (e) {
    fail(e);
    return;
  }
  viewer.scene.globe.baseColor = Cesium.Color.fromCssColorString("#101722");
  window.__cesiumlab.viewer = viewer;
  viewer.scene.backgroundColor = Cesium.Color.fromCssColorString("#05080f");
  if (viewer.cesiumWidget && viewer.cesiumWidget.creditContainer) {
    viewer.cesiumWidget.creditContainer.style.display = "none";
  }

  async function main() {
    var res = await fetch("/api/layers");
    if (!res.ok) throw new Error("GET /api/layers -> " + res.status);
    var layers = await res.json();
    window.__cesiumlab.layers = layers;
    var bounds = null;
    var loaded = 0;

    if (layers.terrain) {
      try {
        var tp = await Cesium.CesiumTerrainProvider.fromUrl(layers.terrain.url);
        viewer.scene.setTerrain(new Cesium.Terrain(tp));
        bounds = layers.terrain.bounds;
        addLayerRow("地形", "quantized-mesh", true, "z" + layers.terrain.minzoom + "-" + layers.terrain.maxzoom);
        loaded++;
      } catch (e) {
        addLayerRow("地形", "quantized-mesh", false);
        window.__cesiumlab.errors.push("terrain: " + (e && e.message ? e.message : e));
      }
    }

    for (var i = 0; i < layers.imagery.length; i++) {
      var img = layers.imagery[i];
      try {
        var provider = new Cesium.UrlTemplateImageryProvider({
          url: img.url,
          minimumLevel: img.minzoom,
          maximumLevel: img.maxzoom,
          tilingScheme: new Cesium.WebMercatorTilingScheme(),
          credit: img.name,
        });
        viewer.imageryLayers.addImageryProvider(provider);
        if (!bounds) bounds = img.bounds;
        addLayerRow("影像", img.name, true, img.tileSize + "px " + img.format);
        loaded++;
      } catch (e) {
        addLayerRow("影像", img.name, false);
        window.__cesiumlab.errors.push("imagery " + img.name + ": " + (e && e.message ? e.message : e));
      }
    }

    for (var j = 0; j < layers.tilesets.length; j++) {
      var ts = layers.tilesets[j];
      try {
        var tileset = await Cesium.Cesium3DTileset.fromUrl(ts.url);
        viewer.scene.primitives.add(tileset);
        if (!bounds && ts.bounds) bounds = ts.bounds;
        addLayerRow("3D Tiles", ts.name, true, "");
        loaded++;
      } catch (e) {
        addLayerRow("3D Tiles", ts.name, false);
        window.__cesiumlab.errors.push("tileset " + ts.name + ": " + (e && e.message ? e.message : e));
      }
    }

    if (bounds) {
      // 斜视角看向数据范围中心，便于观察地形起伏与三维模型
      var rect = Cesium.Rectangle.fromDegrees(bounds[0], bounds[1], bounds[2], bounds[3]);
      var center = Cesium.Rectangle.center(rect);
      var span = Math.max(Cesium.Rectangle.computeWidth(rect), Cesium.Rectangle.computeHeight(rect));
      var range = span * 6371000 * 1.25;
      viewer.camera.lookAt(
        Cesium.Cartographic.toCartesian(center),
        new Cesium.HeadingPitchRange(0, Cesium.Math.toRadians(-32), range)
      );
      viewer.camera.lookAtTransform(Cesium.Matrix4.IDENTITY);
    }

    if (loaded === 0) {
      setStatus("没有可用图层（请先运行 npm run demo）", "error");
    } else {
      setStatus("已加载 " + loaded + " 个图层", "ok");
    }
    window.__cesiumlab.ready = true;
  }

  main().catch(function (e) {
    fail(e);
    window.__cesiumlab.ready = true;
  });
})();
