"""Jupyter server extension for why-reader: one notebook per paper.

GET /why/open?doc=<id>&title=<title>&authors=<authors>&back=<reader url>

Makes why-reader/<title>-<id>.ipynb under the server's root the first time
(a title cell with a link back to the paper, and a GPU check), then redirects
to it in JupyterLab. Later calls only open it, so the notebook is never
overwritten. The handler needs a logged-in Jupyter user, like every other page.

Enable with: ServerApp.jpserver_extensions = {"why_jupyter": True}
"""

import json
import re
from urllib.parse import quote, urlparse

from jupyter_core.utils import ensure_async
from jupyter_server.base.handlers import JupyterHandler
from jupyter_server.utils import url_path_join
from tornado import web

FOLDER = "why-reader"
DOC_ID = re.compile(r"^[A-Za-z0-9_-]{1,128}$")

GPU_CHECK = """\
# Which GPU does this kernel see?
try:
    import torch
    print("torch", torch.__version__, "| CUDA available:", torch.cuda.is_available())
    for i in range(torch.cuda.device_count()):
        print(i, torch.cuda.get_device_name(i))
except ImportError:
    import subprocess
    print("torch is not installed in this kernel")
    print(subprocess.run(["nvidia-smi", "-L"], capture_output=True, text=True).stdout)
"""


def slug(title):
    s = re.sub(r"[^A-Za-z0-9]+", "-", title or "").strip("-").lower()
    return s[:60].rstrip("-") or "paper"


def notebook_name(doc, title):
    return f"{slug(title)}-{doc[:8]}.ipynb"


def safe_back(url):
    """The reader link for the title cell: https (or localhost http) only."""
    try:
        u = urlparse(url or "")
    except ValueError:
        return None
    if u.scheme == "https" or (u.scheme == "http" and u.hostname in ("localhost", "127.0.0.1")):
        # No markdown or HTML can break out of the link target.
        return None if re.search(r"[\s()<>\[\]\"'`]", url) else url
    return None


def md_text(s):
    """Plain text for a markdown cell: no HTML, no link or emphasis syntax."""
    s = re.sub(r"\s+", " ", s or "").strip()
    return re.sub(r"([\\`*_{}\[\]()<>#+!|~])", r"\\\1", s)


def starter_notebook(title, authors, back):
    head = [f"# {md_text(title) or 'Untitled paper'}\n"]
    if authors:
        head.append(f"\n{md_text(authors)}\n")
    if back:
        head.append(f"\n[Open the paper in why-reader]({back})\n")
    def cell(kind, src, n, **kw):
        return {"id": f"why-{n}", "cell_type": kind, "metadata": {}, "source": src, **kw}

    return {
        "nbformat": 4,
        "nbformat_minor": 5,
        "metadata": {
            "kernelspec": {"name": "python3", "display_name": "Python 3", "language": "python"},
            "language_info": {"name": "python"},
        },
        "cells": [
            cell("markdown", "".join(head), 1),
            cell("code", GPU_CHECK, 2, outputs=[], execution_count=None),
            cell("code", "", 3, outputs=[], execution_count=None),
        ],
    }


class OpenPaperHandler(JupyterHandler):
    @web.authenticated
    async def get(self):
        doc = self.get_argument("doc", "")
        if not DOC_ID.match(doc):
            raise web.HTTPError(400, "doc must be a why-reader paper id")
        title = self.get_argument("title", "")[:300]
        authors = self.get_argument("authors", "")[:500]
        back = safe_back(self.get_argument("back", "")[:2000])

        cm = self.contents_manager
        path = f"{FOLDER}/{notebook_name(doc, title)}"
        if not await ensure_async(cm.dir_exists(FOLDER)):
            await ensure_async(cm.save({"type": "directory"}, FOLDER))
        if not await ensure_async(cm.file_exists(path)):
            # Same paper under an old title: reuse its notebook.
            listing = await ensure_async(cm.get(FOLDER, content=True))
            old = [f["path"] for f in listing["content"] if f["name"].endswith(f"-{doc[:8]}.ipynb")]
            if old:
                path = old[0]
            else:
                model = {"type": "notebook", "format": "json", "content": starter_notebook(title, authors, back)}
                await ensure_async(cm.save(model, path))
                self.log.info("why-reader: made %s", path)
        self.redirect(url_path_join(self.base_url, "lab", "tree", quote(path)))


def _jupyter_server_extension_points():
    return [{"module": "why_jupyter"}]


def _load_jupyter_server_extension(serverapp):
    route = url_path_join(serverapp.web_app.settings["base_url"], "why", "open")
    serverapp.web_app.add_handlers(".*$", [(route, OpenPaperHandler)])
    serverapp.log.info("why-reader notebook opener at %s", route)


if __name__ == "__main__":  # pragma: no cover - quick look at the starter cells
    print(json.dumps(starter_notebook("A *test* [paper]", "A. Author", "https://example.org/reader.html#doc=x"), indent=1))
