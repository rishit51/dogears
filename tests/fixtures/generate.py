# /// script
# requires-python = ">=3.12"
# dependencies = ["reportlab==4.4.4", "pillow==11.3.0"]
# ///
"""Generate synthetic documents with uv run tests/fixtures/generate.py."""
from pathlib import Path
from zipfile import ZipFile, ZipInfo

from PIL import Image, ImageDraw
from reportlab.lib.utils import ImageReader
from reportlab.pdfgen.canvas import Canvas

root = Path(__file__).parent
pdf = Canvas(str(root / "text.pdf"), invariant=True)
for page in (1, 2):
    pdf.drawString(72, 720, f"Chapter {page}. The lighthouse keeper visits the lighthouse.")
    pdf.showPage()
pdf.save()

scan = Image.new("RGB", (600, 200), "white")
ImageDraw.Draw(scan).text((20, 40), "The lighthouse keeper", fill="black", font_size=36)
pdf = Canvas(str(root / "scan.pdf"), invariant=True)
pdf.drawImage(ImageReader(scan), 60, 500, width=450, height=150)
pdf.save()

with ZipFile(root / "reflow.epub", "w") as book:
    def add(name, body):
        book.writestr(ZipInfo(name), body)

    add("mimetype", "application/epub+zip")
    add("META-INF/container.xml", """<container version="1.0"
        xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles>
        <rootfile full-path="book.opf" media-type="application/oebps-package+xml"/>
        </rootfiles></container>""")
    add("book.opf", """<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="uid">
        <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
        <dc:identifier id="uid">dogear-fixture</dc:identifier><dc:title>The Keeper</dc:title>
        <dc:language>en</dc:language><meta property="dcterms:modified">2026-12-19T00:00:00Z</meta>
        </metadata><manifest><item id="chapter" href="chapter.xhtml" media-type="application/xhtml+xml" properties="nav"/>
        </manifest><spine><itemref idref="chapter"/></spine></package>""")
    add("chapter.xhtml", """<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops">
        <head><title>The Keeper</title></head><body><nav epub:type="toc"><ol><li>
        <a href="#start">The Keeper</a></li></ol></nav><h1 id="start">The Keeper</h1>"""
        + "".join(f'<p id="p{i}">Day {i}. The lighthouse keeper watches the tide turn.</p>' for i in range(1, 101))
        + "</body></html>")

(root / "broken.pdf").write_bytes(b"%PDF-1.7\ntruncated")
(root / "broken.epub").write_bytes(b"PK\x03\x04truncated")
