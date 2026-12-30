"""桌面 GUI 切片工具测试（AC G1–G5：配置映射、互通、执行等价性、预览、窗口）。"""
from __future__ import annotations

import json
import os
from pathlib import Path

import numpy as np
import pytest
import tifffile

from cesiumlab.gui import config
from cesiumlab.gui.preview import describe_layers, write_preview
from cesiumlab.gui.specs import TASK_ORDER, TASK_SPECS
from cesiumlab.tasks import TASK_TYPES, run_task


def _sample_values(tmp_path: Path) -> dict[str, dict]:
    d = tmp_path / "dem.tif"
    tifffile.imwrite(
        d, np.zeros((16, 16), dtype=np.float32), photometric="minisblack",
        extratags=[
            (33550, 12, 3, (0.05, 0.05, 0.0), True),
            (33922, 12, 6, (0.0, 0.0, 0.0, 100.0, 34.0, 0.0), True),
            (34735, 3, 12, (1, 1, 0, 3, 1024, 0, 1, 2, 2048, 0, 1, 4326), True),
        ],
    )
    common = {"output": str(tmp_path / "out"), "inputs": str(d)}
    return {
        "terrain": {**common, "maxzoom": 2, "scheme": "4326", "tilesize": 65, "tiletrans": "tms", "zip": True},
        "image": {**common, "maxzoom": 2, "scheme": "3857", "tilesize": "256", "tiletrans": "google"},
        "heightmap": {"terrains": str(d), "output": str(tmp_path / "h.png"), "lon": 100.5,
                      "lat": 33.5, "resolution": 2.0, "sectionSize": "15",
                      "sectionNumberX": 4, "sectionNumberY": 4},
        "imageandterrain": {"terrain": str(tmp_path / "ter"), "image": str(tmp_path / "img"),
                            "output": str(tmp_path / "i3t"), "maxLevel": 3,
                            "outPutb3dm": True, "implicitTiling": True},
        "tile2tile": {"direction": "pack", "source": str(tmp_path / "loose"),
                      "output": str(tmp_path / "out.clt"), "zip": True},
        "osgb": {"input_dir": str(tmp_path / "osgb"), "in_srs": "ENU",
                 "srsorigin": "116.4,39.9,0", "output": str(tmp_path / "out"),
                 "reverseTriangle": True, "outPutb3dm": True, "mergeTop": True},
        "model": {"inputs": str(tmp_path / "a.obj"), "output": str(tmp_path / "out"),
                  "mode": "nolod", "outPutb3dm": True, "origin": "116.4,39.9,10",
                  "maxDepth": 3, "leafSize": 500},
        "pdtile_v4": {"inputs": str(d), "output": str(tmp_path / "out"),
                      "maxPointCount": 500, "maxZoom": 12, "saveColor": False,
                      "enuRoot": False, "fields": "intensity,classification"},
        "i3dm": {"input_file": str(tmp_path / "pts.csv"), "model_file": str(tmp_path / "m.glb"),
                 "output": str(tmp_path / "out"), "heading": "[0,360]", "scale": 2.0,
                 "height": 3.0, "seed": 7},
        "3dgs": {"inputs": str(tmp_path / "s.ply"), "output": str(tmp_path / "out"),
                 "maxPointCount": 100, "maxZoom": 8, "spz": False,
                 "origin": "116.4,39.9,0"},
    }


def test_all_task_types_have_gui_specs():
    assert set(TASK_ORDER) == set(TASK_TYPES)
    assert len(TASK_ORDER) == 10
    for key in TASK_ORDER:
        assert TASK_SPECS[key].fields
        assert config.defaults(key)


@pytest.mark.parametrize("ttype", TASK_ORDER)
def test_validate_task_accepts_complete_config(tmp_path, ttype):
    task = config.build_task(ttype, _sample_values(tmp_path)[ttype])
    assert config.validate_task(task) == []


@pytest.mark.parametrize("ttype", TASK_ORDER)
def test_build_and_parse_roundtrip(tmp_path, ttype):
    vals = _sample_values(tmp_path)[ttype]
    task = config.build_task(ttype, vals)
    assert task["type"] == ttype
    parsed_type, parsed_vals = config.parse_task(task)
    assert parsed_type == ttype
    rebuilt = config.build_task(parsed_type, parsed_vals)
    assert rebuilt == task


def test_build_task_contract_details(tmp_path):
    vals = _sample_values(tmp_path)
    ter = config.build_task("terrain", vals["terrain"])
    assert ter["tilescheme"] == {"type": "4326", "tilesize": 65, "tmscompatible": True}
    assert ter["outputs"][0]["serialize"]["zip"] is True
    assert ter["outputs"][0]["serialize"]["tiletrans"] == "tms"

    img = config.build_task("image", vals["image"])
    assert img["tilescheme"]["type"] == 3857
    assert img["tilescheme"]["tilesize"] == 256
    assert img["outputs"][0]["serialize"]["tiletrans"] == "google"

    pack = config.build_task("tile2tile", vals["tile2tile"])
    assert "file" in pack["input"] and "sqlite" in pack["output"]
    unpack = config.build_task("tile2tile", {**vals["tile2tile"], "direction": "unpack"})
    assert "sqlite" in unpack["input"] and unpack["output"]["type"] == "file"

    assert config.build_task("heightmap", vals["heightmap"])["options"]["sectionSize"] == 15
    assert config.build_task("model", vals["model"])["origin"] == {"lon": 116.4, "lat": 39.9, "height": 10.0}
    assert config.build_task("pdtile_v4", vals["pdtile_v4"])["fields"] == ["intensity", "classification"]


def test_build_task_rejects_missing_required():
    with pytest.raises(ValueError, match="请填写"):
        config.build_task("terrain", {"inputs": ""})


def test_validate_inputs(tmp_path):
    vals = _sample_values(tmp_path)["terrain"]
    assert config.validate_inputs(config.build_task("terrain", vals)) == []
    bad = config.build_task("terrain", {**vals, "inputs": str(tmp_path / "missing.tif")})
    errs = config.validate_inputs(bad)
    assert len(errs) == 1 and "不存在" in errs[0]


def test_gui_task_matches_cli_output(tmp_path):
    """AC G2：GUI 表单生成的 task 与直接传 CLI 同一 task JSON 产物字节级一致。"""
    dem = tmp_path / "dem.tif"
    w, h, res, min_x, max_y = 120, 32, 0.05, 100.0, 34.0
    lon = min_x + np.arange(w) * res
    lat = max_y - np.arange(h) * res
    LON, LAT = np.meshgrid(lon, lat)
    data = ((LON - 100.0) * 20.0 + (LAT - 30.0) * 10.0).astype(np.float32)
    tifffile.imwrite(
        dem, data, photometric="minisblack",
        extratags=[
            (33550, 12, 3, (res, res, 0.0), True),
            (33922, 12, 6, (0.0, 0.0, 0.0, min_x, max_y, 0.0), True),
            (34735, 3, 12, (1, 1, 0, 3, 1024, 0, 1, 2, 2048, 0, 1, 4326), True),
        ],
    )
    out_gui, out_cli = tmp_path / "out_gui", tmp_path / "out_cli"
    vals = {"inputs": str(dem), "maxzoom": 2, "output": str(out_gui),
            "scheme": "4326", "tilesize": 65, "tiletrans": "tms", "zip": False}
    task = config.build_task("terrain", vals)
    config.save_task_file(task, tmp_path / "task.json")
    assert run_task(task, log=lambda *_: None)
    cli_task = config.load_task_file(tmp_path / "task.json")
    cli_task["outputs"][0]["serialize"]["path"] = str(out_cli)
    assert run_task(cli_task, log=lambda *_: None)
    files_gui = sorted(p.relative_to(out_gui).as_posix() for p in out_gui.rglob("*") if p.is_file())
    files_cli = sorted(p.relative_to(out_cli).as_posix() for p in out_cli.rglob("*") if p.is_file())
    assert files_gui == files_cli and len(files_gui) > 0
    for rel in files_gui:
        assert (out_gui / rel).read_bytes() == (out_cli / rel).read_bytes()


def test_write_preview_detects_current_output(tmp_path):
    (tmp_path / "ter").mkdir()
    (tmp_path / "ter" / "layer.json").write_text("{}", encoding="utf-8")
    (tmp_path / "ter" / "meta.json").write_text(
        json.dumps({"latLonBounds": {"west": 100, "south": 28, "east": 112, "north": 40}}), encoding="utf-8")
    (tmp_path / "img").mkdir()
    (tmp_path / "img" / "tilemapresource.xml").write_text("<TileMap/>", encoding="utf-8")
    (tmp_path / "i3t").mkdir()
    (tmp_path / "i3t" / "tileset.json").write_text("{}", encoding="utf-8")
    info = describe_layers(tmp_path)
    assert info["terrain"] == "ter"
    assert info["image"] == "img"
    assert info["tileset"] == "i3t/tileset.json"
    assert info["bounds"] == (100.0, 28.0, 112.0, 40.0)
    p = write_preview(tmp_path)
    html = p.read_text(encoding="utf-8")
    assert "CesiumTerrainProvider.fromUrl" in html
    assert "UrlTemplateImageryProvider" in html
    assert "Cesium3DTileset.fromUrl" in html


def test_qt_main_window_offscreen():
    pytest.importorskip("PySide6")
    os.environ.setdefault("QT_QPA_PLATFORM", "offscreen")
    from PySide6.QtWidgets import QApplication
    from cesiumlab.gui.app import MainWindow

    app = QApplication.instance() or QApplication([])
    win = MainWindow()
    assert win.task_list.count() == len(TASK_ORDER)
    assert win.tabs.count() == 2
    assert len(win._widgets) == len(TASK_SPECS[TASK_ORDER[0]].fields)
    win.task_list.setCurrentRow(1)  # image
    assert win._current_type == "image"
    assert win._widgets["tilesize"].currentText() == "256"
    win.tabs.setCurrentIndex(1)
    assert json.loads(win.json_edit.toPlainText())["type"] == "image"
    win.close()
