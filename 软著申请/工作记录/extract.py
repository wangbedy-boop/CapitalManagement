from pathlib import Path
from docx import Document
root=Path.cwd()
out=root/'软著申请/工作记录/文档提取.txt'
with out.open('w',encoding='utf-8') as f:
 for p in root.rglob('*.docx'):
  if p.name.startswith('~$'): continue
  d=Document(p);f.write('\nFILE '+str(p.relative_to(root))+'\n')
  for para in d.paragraphs:
   if para.text:f.write(para.text+'\n')
  for t in d.tables:
   for row in t.rows:f.write(' | '.join(c.text for c in row.cells)+'\n')
print(out)
