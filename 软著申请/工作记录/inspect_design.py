from pathlib import Path
from docx import Document
p=next(Path('软著申请/参考资料').rglob('设计说明书.docx'));d=Document(p)
for i,p in enumerate(d.paragraphs):
 print(i,p.style.name,repr(p.text),'IMAGES',len(p._p.xpath('.//w:drawing')))
for i,t in enumerate(d.tables):
 print('TABLE',i)
 for r in t.rows:print([c.text for c in r.cells])
print('sections',[(s.page_width,s.page_height,s.top_margin,s.bottom_margin) for s in d.sections])
