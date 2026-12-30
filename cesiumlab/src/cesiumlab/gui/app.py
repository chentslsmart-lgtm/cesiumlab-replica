"""CesiumLab 净室复刻 · 桌面 GUI 切片工具（PySide6）。

启动：`python -m cesiumlab gui`
所有任务经 config.build_task → run_task 执行，与 CLI 共用同一 task JSON 契约。
"""
from __future__ import annotations

import json
import os
import socket
import sys
import threading
import traceback
import webbrowser
from datetime import datetime
from pathlib import Path

from PySide6.QtCore import QThread, QTimer, Qt, Signal, QUrl
from PySide6.QtGui import QAction, QDesktopServices, QFont
from PySide6.QtWidgets import (
    QApplication, QCheckBox, QComboBox, QFileDialog, QFormLayout, QFrame,
    QHBoxLayout, QLabel, QLineEdit, QListWidget, QListWidgetItem,
    QMainWindow, QMessageBox, QPlainTextEdit, QProgressBar, QPushButton,
    QSplitter, QTabWidget, QTableWidget, QTableWidgetItem,
    QVBoxLayout, QWidget,
)

from ..server import serve
from ..tasks import run_task
from . import config
from .preview import write_preview
from .specs import TASK_ORDER, TASK_SPECS

_STYLE = """
QMainWindow, QWidget { background: #f5f7fb; color: #1f2937;
  font-family: "PingFang SC", "Helvetica Neue", "Microsoft YaHei", sans-serif; font-size: 13px; }
QToolBar { background: #1e293b; border: none; padding: 6px 10px; spacing: 6px; }
QToolBar QToolButton { color: #f8fafc; background: #334155; border: 1px solid #475569;
  border-radius: 5px; padding: 6px 12px; font-weight: 600; }
QToolBar QToolButton:hover { background: #475569; }
QToolBar QToolButton:disabled { background: #273449; color: #64748b; }
QListWidget { background: #ffffff; border: 1px solid #dbe3ef; border-radius: 6px; }
QListWidget::item { padding: 10px 12px; border-bottom: 1px solid #eef2f7; }
QListWidget::item:selected { background: #e0f2fe; color: #0369a1; font-weight: 600; }
QLineEdit, QComboBox, QPlainTextEdit { background: #ffffff; border: 1px solid #cbd5e1;
  border-radius: 5px; padding: 5px 8px; selection-background-color: #bae6fd; }
QLineEdit:focus, QComboBox:focus, QPlainTextEdit:focus { border: 1px solid #0284c7; }
QPushButton { background: #0284c7; color: #fff; border: none; border-radius: 5px;
  padding: 6px 14px; font-weight: 600; }
QPushButton:hover { background: #0369a1; }
QPushButton:disabled { background: #94a3b8; }
QPushButton.secondary { background: #e2e8f0; color: #1e293b; }
QPushButton.secondary:hover { background: #cbd5e1; }
QTabWidget::pane { border: 1px solid #dbe3ef; border-radius: 6px; background: #fff; }
QTabBar::tab { padding: 7px 16px; background: #e8eef7; color: #475569; font-weight: 600; }
QTabBar::tab:selected { background: #ffffff; color: #0369a1; }
QProgressBar { border: 1px solid #cbd5e1; border-radius: 4px; background: #fff;
  text-align: center; height: 18px; }
QProgressBar::chunk { background: #0284c7; border-radius: 3px; }
QHeaderView::section { background: #e8eef7; color: #334155; padding: 5px; font-weight: 600; }
QTableWidget { background: #fff; gridline-color: #eef2f7; }
QFrame#hint { background: #e0f2fe; border: 1px solid #bae6fd; border-radius: 5px; color: #075985; }
"""


class TaskCancelled(Exception):
    pass


class TaskWorker(QThread):
    line = Signal(str)
    done = Signal(bool, str)

    def __init__(self, task: dict, stop_event: threading.Event, parent=None):
        super().__init__(parent)
        self.task = task
        self.stop_event = stop_event

    def _log(self, msg: str) -> None:
        if self.stop_event.is_set():
            raise TaskCancelled("用户已停止任务")
        self.line.emit(str(msg))

    def run(self) -> None:
        try:
            ok = run_task(self.task, log=self._log)
            self.done.emit(bool(ok), "任务完成" if ok else "任务失败（见日志）")
        except TaskCancelled as e:
            self.done.emit(False, str(e))
        except Exception as e:
            self.line.emit(traceback.format_exc())
            self.done.emit(False, f"异常: {e}")


class MainWindow(QMainWindow):
    def __init__(self):
        super().__init__()
        self.setWindowTitle("CesiumLab 复刻 · 地理数据切片工具")
        self.resize(1280, 820)
        self.setStyleSheet(_STYLE)
        self._form_cache: dict[str, dict] = {}
        self._widgets: dict[str, QWidget] = {}
        self._current_type = TASK_ORDER[0]
        self._worker: TaskWorker | None = None
        self._stop_event = threading.Event()
        self._server_thread: threading.Thread | None = None
        self._server_port: int | None = None
        self._server_root: str | None = None
        self._build_ui()
        self._select_task(TASK_ORDER[0])

    # ---------------- UI 构建 ----------------
    def _build_ui(self) -> None:
        tb = self.addToolBar("主工具栏")
        tb.setMovable(False)

        def act(text: str, slot, tip: str = "") -> QAction:
            a = QAction(text, self)
            a.triggered.connect(slot)
            if tip:
                a.setToolTip(tip)
            tb.addAction(a)
            return a

        self.act_run = act("▶ 执行任务", self.on_run, "按当前配置执行切片")
        self.act_stop = act("■ 停止", self.on_stop, "停止当前任务")
        self.act_stop.setEnabled(False)
        act("导入配置", self.on_import, "导入 CLI 兼容的 task.json")
        act("导出配置", self.on_export, "导出 task.json 供 CLI 复现")
        act("打开输出目录", self.on_open_output, "在文件管理器中查看输出")
        act("分发与预览", self.on_serve_preview, "启动本地服务并预览当前输出")

        central = QWidget()
        root = QHBoxLayout(central)
        root.setContentsMargins(10, 10, 10, 10)
        root.setSpacing(10)

        # 左侧任务列表
        left = QVBoxLayout()
        left.addWidget(QLabel("<b>切片任务类型</b>"))
        self.task_list = QListWidget()
        self.task_list.setHorizontalScrollBarPolicy(Qt.ScrollBarAlwaysOff)
        self.task_list.setFixedWidth(230)
        for key in TASK_ORDER:
            spec = TASK_SPECS[key]
            item = QListWidgetItem(f"{spec.name}  ·  {key}")
            item.setToolTip(spec.summary)
            self.task_list.addItem(item)
        self.task_list.currentRowChanged.connect(self._on_task_row)
        left.addWidget(self.task_list)
        self.summary_lbl = QLabel("")
        self.summary_lbl.setWordWrap(True)
        self.summary_lbl.setObjectName("hint")
        left.addWidget(self.summary_lbl)
        root.addLayout(left)

        # 中间配置区
        self.tabs = QTabWidget()
        self.form_host = QWidget()
        self.form_layout = QFormLayout(self.form_host)
        self.form_layout.setContentsMargins(14, 14, 14, 14)
        self.form_layout.setLabelAlignment(Qt.AlignRight)
        self.form_layout.setHorizontalSpacing(12)
        self.form_layout.setVerticalSpacing(8)
        self.tabs.addTab(self.form_host, "参数表单")
        self.json_edit = QPlainTextEdit()
        self.json_edit.setFont(QFont("Menlo", 12))
        self.tabs.addTab(self.json_edit, "JSON 配置（与 CLI 互通）")
        self.tabs.currentChanged.connect(self._on_tab_changed)
        root.addWidget(self.tabs, stretch=3)

        # 右侧：队列 + 进度 + 日志
        right = QSplitter(Qt.Vertical)
        top = QWidget()
        tv = QVBoxLayout(top)
        tv.setContentsMargins(0, 0, 0, 0)
        tv.addWidget(QLabel("<b>任务队列</b>"))
        self.queue = QTableWidget(0, 4)
        self.queue.setHorizontalScrollBarPolicy(Qt.ScrollBarAlwaysOff)
        self.queue.setHorizontalHeaderLabels(["时间", "任务", "输出", "状态"])
        self.queue.horizontalHeader().setStretchLastSection(True)
        self.queue.setColumnWidth(0, 60)
        self.queue.setColumnWidth(1, 90)
        self.queue.setColumnWidth(2, 110)
        self.queue.setEditTriggers(QTableWidget.NoEditTriggers)
        self.queue.setSelectionBehavior(QTableWidget.SelectRows)
        self.queue.doubleClicked.connect(self._on_queue_double)
        tv.addWidget(self.queue)
        self.progress = QProgressBar()
        self.progress.setTextVisible(True)
        tv.addWidget(self.progress)
        right.addWidget(top)

        bottom = QWidget()
        bv = QVBoxLayout(bottom)
        bv.setContentsMargins(0, 0, 0, 0)
        bv.addWidget(QLabel("<b>运行日志</b>"))
        self.log_view = QPlainTextEdit()
        self.log_view.setReadOnly(True)
        self.log_view.setLineWrapMode(QPlainTextEdit.WidgetWidth)
        self.log_view.setFont(QFont("Menlo", 11))
        bv.addWidget(self.log_view)
        right.addWidget(bottom)
        right.setSizes([260, 480])
        root.addWidget(right, stretch=2)
        self.setCentralWidget(central)

        self.statusBar().showMessage("请选择真实输入数据，配置参数后点击「执行任务」")

    def showEvent(self, event) -> None:
        super().showEvent(event)
        # 首次进入事件循环后重建表单，确保 Qt polish 完成布局激活
        if self.form_layout.geometry().isEmpty():
            QTimer.singleShot(0, lambda: self._build_form(self._current_type))

    def _build_form(self, ttype: str) -> None:
        while self.form_layout.rowCount():
            self.form_layout.removeRow(0)
        self._widgets.clear()
        spec = TASK_SPECS[ttype]
        vals = self._form_cache.get(ttype) or config.defaults(ttype)
        for f in spec.fields:
            row_widget = QWidget()
            row = QHBoxLayout(row_widget)
            row.setContentsMargins(0, 0, 0, 0)
            row.setSpacing(6)
            widget: QWidget
            if f.kind == "choice":
                widget = QComboBox()
                widget.addItems(list(f.choices))
                cur = str(vals.get(f.key, f.default))
                idx = widget.findText(cur)
                if idx >= 0:
                    widget.setCurrentIndex(idx)
                row.addWidget(widget, stretch=1)
            elif f.kind == "bool":
                widget = QCheckBox()
                widget.setChecked(bool(vals.get(f.key, f.default)))
                row.addWidget(widget, stretch=1)
            else:
                widget = QLineEdit(str(vals.get(f.key, f.default) or ""))
                row.addWidget(widget, stretch=1)
                if f.kind in ("files", "file", "dir", "save_dir", "save_file", "path"):
                    btn = QPushButton("浏览…")
                    btn.setObjectName("secondary")
                    btn.clicked.connect(lambda _=False, ff=f, w=widget: self._browse(ff, w))
                    row.addWidget(btn)
            self.form_layout.addRow(f.label + ":", row_widget)
            self._widgets[f.key] = widget
            if f.hint:
                self.form_layout.addRow("", QLabel(f"<i>{f.hint}</i>"))

    def _browse(self, f, line: QLineEdit) -> None:
        start = line.text().strip() or str(Path.home())
        if f.kind == "files":
            paths, _ = QFileDialog.getOpenFileNames(self, f.label, start, f.file_filter)
            if paths:
                line.setText(";".join(paths))
        elif f.kind == "file":
            p, _ = QFileDialog.getOpenFileName(self, f.label, start, f.file_filter)
            if p:
                line.setText(p)
        elif f.kind == "dir":
            p = QFileDialog.getExistingDirectory(self, f.label, start)
            if p:
                line.setText(p)
        elif f.kind == "save_dir":
            p = QFileDialog.getExistingDirectory(self, f.label, start)
            if p:
                line.setText(p)
        elif f.kind == "save_file":
            p, _ = QFileDialog.getSaveFileName(self, f.label, start, f.file_filter)
            if p:
                line.setText(p)
        elif f.kind == "path":
            direction = str(self._form_values().get("direction", "pack"))
            if f.key == "output":
                if direction == "pack":
                    p, _ = QFileDialog.getSaveFileName(self, f.label, start, "CLT (*.clt);;所有文件 (*)")
                else:
                    p = QFileDialog.getExistingDirectory(self, f.label, start)
            else:
                if direction == "pack":
                    p = QFileDialog.getExistingDirectory(self, f.label, start)
                else:
                    p, _ = QFileDialog.getOpenFileName(self, f.label, start, "CLT (*.clt);;所有文件 (*)")
            if p:
                line.setText(p)

    def _form_values(self) -> dict:
        out = {}
        for key, w in self._widgets.items():
            if isinstance(w, QLineEdit):
                out[key] = w.text().strip()
            elif isinstance(w, QComboBox):
                out[key] = w.currentText()
            elif isinstance(w, QCheckBox):
                out[key] = w.isChecked()
        return out

    # ---------------- 交互 ----------------
    def _select_task(self, ttype: str) -> None:
        self._current_type = ttype
        spec = TASK_SPECS[ttype]
        self.summary_lbl.setText(f"<b>{spec.name}</b><br>{spec.summary}")
        self._build_form(ttype)
        self.tabs.setCurrentIndex(0)
        self._sync_json_from_form()

    def _on_task_row(self, row: int) -> None:
        if 0 <= row < len(TASK_ORDER):
            self._form_cache[self._current_type] = self._form_values()
            self._select_task(TASK_ORDER[row])

    def _on_tab_changed(self, idx: int) -> None:
        if idx == 1:  # 表单 → JSON
            self._sync_json_from_form()
        elif idx == 0:  # JSON → 表单
            try:
                task = json.loads(self.json_edit.toPlainText())
                ttype, vals = config.parse_task(task)
                self._form_cache[ttype] = vals
                self._current_type = ttype
                row = TASK_ORDER.index(ttype)
                self.task_list.blockSignals(True)
                self.task_list.setCurrentRow(row)
                self.task_list.blockSignals(False)
                self.summary_lbl.setText(f"<b>{TASK_SPECS[ttype].name}</b><br>{TASK_SPECS[ttype].summary}")
                self._build_form(ttype)
            except Exception as e:
                QMessageBox.warning(self, "JSON 无法回填表单", f"{e}\n已保留 JSON 视图，可直接执行。")
                self.tabs.blockSignals(True)
                self.tabs.setCurrentIndex(1)
                self.tabs.blockSignals(False)

    def _sync_json_from_form(self) -> None:
        try:
            task = config.build_task(self._current_type, self._form_values(), strict=False)
            self.json_edit.setPlainText(json.dumps(task, ensure_ascii=False, indent=2))
        except ValueError:
            pass

    def _current_task(self) -> dict:
        if self.tabs.currentIndex() == 1:
            return json.loads(self.json_edit.toPlainText())
        return config.build_task(self._current_type, self._form_values(), strict=False)

    def _log(self, text: str) -> None:
        self.log_view.appendPlainText(text.rstrip())

    def _output_of(self, task: dict) -> str:
        out = task.get("output")
        if isinstance(out, str):
            return out
        if isinstance(out, dict):
            return str(out.get("path") or (out.get("sqlite") or {}).get("path") or "")
        outs = task.get("outputs") or []
        if outs and isinstance(outs[0], dict):
            return str((outs[0].get("serialize") or {}).get("path") or "")
        return ""

    def _queue_row(self, ttype: str, output: str, status: str) -> int:
        row = self.queue.rowCount()
        self.queue.insertRow(row)
        for col, val in enumerate((datetime.now().strftime("%H:%M:%S"), ttype, output, status)):
            self.queue.setItem(row, col, QTableWidgetItem(val))
        return row

    def _set_status(self, row: int, status: str) -> None:
        self.queue.setItem(row, 3, QTableWidgetItem(status))

    def on_run(self) -> None:
        if self._worker and self._worker.isRunning():
            return
        try:
            task = self._current_task()
        except (ValueError, json.JSONDecodeError) as e:
            QMessageBox.warning(self, "配置错误", str(e))
            return
        errors = config.validate_task(task) + config.validate_inputs(task)
        if errors:
            QMessageBox.warning(self, "输入检查未通过", "\n".join(errors))
            return
        ttype = str(task.get("type", ""))
        output = self._output_of(task)
        row = self._queue_row(ttype, output, "运行中")
        self._log(f"=== 开始任务 {ttype} → {output or '(未指定输出)'} ===")
        self._stop_event.clear()
        self.progress.setRange(0, 0)
        self.act_run.setEnabled(False)
        self.act_stop.setEnabled(True)
        self.statusBar().showMessage(f"正在执行 {ttype} …")
        self._worker = TaskWorker(task, self._stop_event, self)
        self._worker.line.connect(self._log)
        self._worker.done.connect(lambda ok, msg, r=row: self._on_done(r, ok, msg))
        self._worker.start()

    def _on_done(self, row: int, ok: bool, msg: str) -> None:
        self._set_status(row, "完成" if ok else "失败/停止")
        self.progress.setRange(0, 1)
        self.progress.setValue(1 if ok else 0)
        self.act_run.setEnabled(True)
        self.act_stop.setEnabled(False)
        self._log(f"=== {msg} ===")
        self.statusBar().showMessage(msg)
        if ok:
            self._last_output = self.queue.item(row, 2).text()

    def on_stop(self) -> None:
        self._stop_event.set()
        self.act_stop.setEnabled(False)
        self._log("=== 正在停止（等待当前步骤退出）… ===")

    def on_import(self) -> None:
        p, _ = QFileDialog.getOpenFileName(self, "导入任务配置", str(Path.home()), "JSON (*.json)")
        if not p:
            return
        try:
            task = config.load_task_file(p)
            ttype, vals = config.parse_task(task)
        except Exception as e:
            QMessageBox.warning(self, "导入失败", str(e))
            return
        self._form_cache[ttype] = vals
        self._current_type = ttype
        row = TASK_ORDER.index(ttype)
        self.task_list.blockSignals(True)
        self.task_list.setCurrentRow(row)
        self.task_list.blockSignals(False)
        self.summary_lbl.setText(f"<b>{TASK_SPECS[ttype].name}</b><br>{TASK_SPECS[ttype].summary}")
        self._build_form(ttype)
        self.json_edit.setPlainText(json.dumps(task, ensure_ascii=False, indent=2))
        self.tabs.setCurrentIndex(0)
        self.statusBar().showMessage(f"已导入 {Path(p).name}")

    def on_export(self) -> None:
        try:
            task = self._current_task()
        except (ValueError, json.JSONDecodeError) as e:
            QMessageBox.warning(self, "导出失败", str(e))
            return
        p, _ = QFileDialog.getSaveFileName(self, "导出任务配置", "task.json", "JSON (*.json)")
        if not p:
            return
        config.save_task_file(task, p)
        self.statusBar().showMessage(f"已导出 {p}（可用 python -m cesiumlab --task 复现）")

    def _selected_output(self) -> str | None:
        cur = self.queue.currentRow()
        if cur >= 0 and self.queue.item(cur, 2):
            return self.queue.item(cur, 2).text()
        return getattr(self, "_last_output", None) or self._output_of(self._safe_task())

    def _safe_task(self) -> dict:
        try:
            return self._current_task()
        except Exception:
            return {}

    def on_open_output(self) -> None:
        path = self._selected_output()
        if not path:
            QMessageBox.information(self, "打开输出目录", "尚无输出路径")
            return
        p = Path(path)
        target = p if p.is_dir() else p.parent
        if not target.exists():
            QMessageBox.warning(self, "打开输出目录", f"目录不存在: {target}")
            return
        QDesktopServices.openUrl(QUrl.fromLocalFile(str(target)))

    def on_serve_preview(self) -> None:
        path = self._selected_output()
        if not path:
            QMessageBox.information(self, "分发与预览", "尚无输出路径，请先执行切片任务")
            return
        root = Path(path)
        root = root if root.is_dir() else root.parent
        if not root.exists():
            QMessageBox.warning(self, "分发与预览", f"输出目录不存在: {root}")
            return
        try:
            preview = write_preview(root)
            if self._server_thread and self._server_thread.is_alive() and self._server_root == str(root):
                port = self._server_port
            else:
                port = self._free_port()
                self._server_root = str(root)
                self._server_port = port
                self._server_thread = threading.Thread(
                    target=serve, args=(str(root),), kwargs={"host": "127.0.0.1", "port": port},
                    daemon=True)
                self._server_thread.start()
            url = f"http://127.0.0.1:{port}/{preview.name}"
            webbrowser.open(url)
            self._log(f"=== 分发服务已就绪: {url} ===")
            self.statusBar().showMessage(url)
        except Exception as e:
            QMessageBox.warning(self, "分发失败", str(e))

    @staticmethod
    def _free_port() -> int:
        with socket.socket() as s:
            s.bind(("127.0.0.1", 0))
            return s.getsockname()[1]

    def _on_queue_double(self) -> None:
        self.on_open_output()


def main(argv=None) -> int:
    app = QApplication(argv or sys.argv)
    win = MainWindow()
    win.show()
    return app.exec()


if __name__ == "__main__":
    raise SystemExit(main())
