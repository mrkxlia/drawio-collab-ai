"""Builds the attachment fixtures of the AI tests (small, Japanese text).

  uv venv v && VIRTUAL_ENV=v uv pip install python-pptx==1.0.2 python-docx==1.1.2 openpyxl==3.1.5
  v/bin/python tests/fixtures/ai/make.py
  # PDF / PNG / LibreOffice-written pptx from arch.pptx (LibreOffice):
  cd tests/fixtures/ai && soffice --headless --convert-to pdf arch.pptx && soffice --headless --convert-to png arch.pptx
  mkdir -p lo && soffice --headless --convert-to pptx --outdir lo arch.pptx && mv lo/arch.pptx arch-lo.pptx && rmdir lo
  # a PDF with no text layer (like a scan): the PNG of the slide as a PDF
  mkdir -p scan && soffice --headless --convert-to pdf --outdir scan arch.png && mv scan/arch.pdf scan.pdf && rmdir scan
  # an old-format PowerPoint file (read through the Office converter)
  mkdir -p old && soffice --headless --convert-to ppt --outdir old arch.pptx && mv old/arch.ppt arch.ppt && rmdir old
"""
import os, random, struct, zlib
from pptx import Presentation
from pptx.util import Emu, Pt
from pptx.enum.shapes import MSO_SHAPE, MSO_CONNECTOR
from pptx.oxml.ns import qn
from docx import Document
from openpyxl import Workbook

HERE = os.path.dirname(os.path.abspath(__file__))
PX = 9525

def png(w, h, seed=1):
    random.seed(seed)
    raw = b''.join(b'\0' + bytes(random.randrange(256) for _ in range(w * 3)) for _ in range(h))
    def chunk(t, d):
        return struct.pack('>I', len(d)) + t + d + struct.pack('>I', zlib.crc32(t + d) & 0xffffffff)
    return b'\x89PNG\r\n\x1a\n' + chunk(b'IHDR', struct.pack('>IIBBBBB', w, h, 8, 2, 0, 0, 0)) + chunk(b'IDAT', zlib.compress(raw)) + chunk(b'IEND', b'')

def box(shapes, kind, x, y, w, h, text):
    s = shapes.add_shape(kind, Emu(x * PX), Emu(y * PX), Emu(w * PX), Emu(h * PX))
    s.text_frame.text = text
    return s

def arrow(slide, a, b):
    c = slide.shapes.add_connector(MSO_CONNECTOR.STRAIGHT, 0, 0, 0, 0)
    c.begin_connect(a, 3)
    c.end_connect(b, 1)
    ln = c.line._get_or_add_ln()
    tail = ln.makeelement(qn('a:tailEnd'), {'type': 'triangle'})
    ln.append(tail)
    return c

# ---------- pptx: an architecture slide and a requirements slide ----------
prs = Presentation()
prs.slide_width, prs.slide_height = Emu(960 * PX), Emu(540 * PX)
s1 = prs.slides.add_slide(prs.slide_layouts[6])
t = s1.shapes.add_textbox(Emu(30 * PX), Emu(10 * PX), Emu(600 * PX), Emu(40 * PX))
t.text_frame.text = 'Web システム構成（案）'
inet = box(s1.shapes, MSO_SHAPE.CLOUD, 30, 220, 120, 80, 'インターネット')
vpc = box(s1.shapes, MSO_SHAPE.RECTANGLE, 200, 80, 720, 420, 'VPC 10.0.0.0/16')
alb = box(s1.shapes, MSO_SHAPE.ROUNDED_RECTANGLE, 240, 230, 120, 60, 'ALB')
# the two web servers are a group (offsets inside a group are in child space)
g = s1.shapes.add_group_shape()
w1 = box(g.shapes, MSO_SHAPE.RECTANGLE, 440, 150, 120, 60, 'Web-1\nAZ-a')
w2 = box(g.shapes, MSO_SHAPE.RECTANGLE, 440, 310, 120, 60, 'Web-2\nAZ-c')
db = box(s1.shapes, MSO_SHAPE.FLOWCHART_MAGNETIC_DISK, 680, 220, 140, 80, 'RDS (MySQL)\nMulti-AZ')
for a, b in [(inet, alb), (alb, w1), (alb, w2), (w1, db), (w2, db)]:
    arrow(s1, a, b)
img = os.path.join(HERE, '_logo.png')
open(img, 'wb').write(png(60, 40))
pic = s1.shapes.add_picture(img, Emu(860 * PX), Emu(10 * PX), Emu(60 * PX), Emu(40 * PX))
pic._element.nvPicPr.cNvPr.set('descr', '会社ロゴ')
s2 = prs.slides.add_slide(prs.slide_layouts[1])
s2.shapes.title.text = '要件'
s2.placeholders[1].text_frame.text = '冗長化: Web は 2 AZ'
s2.placeholders[1].text_frame.add_paragraph().text = '監視: CloudWatch でアラーム'
prs.save(os.path.join(HERE, 'arch.pptx'))
os.remove(img)

# ---------- docx: a short design document with a table ----------
d = Document()
d.add_heading('受注システム 基本設計', 1)
d.add_paragraph('利用者はインターネットから CloudFront 経由で アクセスする。')
tb = d.add_table(rows=1, cols=3)
for c, v in zip(tb.rows[0].cells, ['サーバー', '役割', 'サブネット']):
    c.text = v
for row in [['api-1', 'API', 'private-a'], ['api-2', 'API', 'private-c'], ['batch', '夜間バッチ', 'private-a']]:
    for c, v in zip(tb.add_row().cells, row):
        c.text = v
d.add_paragraph('DB は Aurora PostgreSQL を使う & 毎日バックアップする。')
d.save(os.path.join(HERE, 'spec.docx'))

# ---------- xlsx: two sheets ----------
wb = Workbook()
ws = wb.active
ws.title = 'サーバー一覧'
ws.append(['名前', '種別', 'サブネット', 'vCPU'])
ws.append(['web-1', 'EC2', 'public-a', 2])
ws.append(['web-2', 'EC2', 'public-c', 2])
ws.append(['db', 'RDS', 'private-a', 4])
ws['F6'] = '備考: db は Multi-AZ'
n = wb.create_sheet('ネットワーク')
n.append(['サブネット', 'CIDR'])
n.append(['public-a', '10.0.1.0/24'])
n.append(['private-a', '10.0.11.0/24'])
wb.save(os.path.join(HERE, 'inventory.xlsx'))
print('ok')
