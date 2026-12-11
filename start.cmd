@echo off
rem 雙擊啟動 WebGit:在 http://localhost:8787 提供 web/ 資料夾(不快取,改版後不會看到舊畫面),並打開瀏覽器
cd /d "%~dp0"
python serve.py
pause
