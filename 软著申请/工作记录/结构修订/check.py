from zipfile import ZipFile
from lxml import etree as E
from pathlib import Path
x=E.fromstring(ZipFile('软著申请/产出成果/设计说明书.docx').read('word/document.xml'))
for t in x.iter():
 if t.text and any(s in t.text for s in ['救援','教官','队员','微信','体征','阿里云','Coze']):print(t.tag,t.text[:300])
