"""
本機測試用伺服器（只在自己電腦上使用，不會部署）

用法：在這個資料夾執行
    python dev-server.py
然後用瀏覽器打開 http://localhost:8000

與 python -m http.server 的差別：
- 強制 .js / .json 使用正確的檔案類型（Windows 上預設可能是 text/plain，導致 Service Worker 無法註冊）
- 停用快取，改完檔案重新整理就能看到最新版
"""
import http.server
import os
import socketserver

PORT = 8000
os.chdir(os.path.dirname(os.path.abspath(__file__)))


class Handler(http.server.SimpleHTTPRequestHandler):
    extensions_map = {
        **http.server.SimpleHTTPRequestHandler.extensions_map,
        '.js': 'text/javascript',
        '.mjs': 'text/javascript',
        '.json': 'application/json',
        '.webmanifest': 'application/manifest+json',
        '.png': 'image/png',
        '.svg': 'image/svg+xml',
    }

    def end_headers(self):
        self.send_header('Cache-Control', 'no-store')
        super().end_headers()


class Server(socketserver.ThreadingMixIn, http.server.HTTPServer):
    daemon_threads = True
    allow_reuse_address = True


if __name__ == '__main__':
    with Server(('127.0.0.1', PORT), Handler) as httpd:
        print(f'本機測試伺服器已啟動：http://localhost:{PORT}  （按 Ctrl+C 停止）')
        httpd.serve_forever()
