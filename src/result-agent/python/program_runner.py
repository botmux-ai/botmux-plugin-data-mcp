"""Trusted entry point for the operating-system sandbox around result programs."""
import csv
from pathlib import Path, PurePosixPath
import re
import resource
import runpy
import stat
import struct
import sys
import unicodedata
import xml.etree.ElementTree as ET
import zipfile
import zlib

MAX_FILE = 8 * 1024 * 1024
MAX_TOTAL = 16 * 1024 * 1024
LIMIT_FILES = 6
NUMBER = re.compile(r'[+-]?(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+)(?:[Ee][+-]?[0-9]+)?%?')
ACTIVE_TEXT = re.compile(r'@|[a-z][a-z0-9.+-]*://|\b(?:www\.|mailto:|lark:|feishu:)|'
                         r'//[a-z0-9-]+\.|\b(?:tel|sms|data|javascript|file):|(?:[\w-]+\.)+[a-z]{2,63}\b', re.I)
XLSX_ACTIVE = re.compile(r'(?:^|/)(?:externallinks|connections|querytables|embeddings|activex|'
                         r'ctrlprops|macrosheets|vbaproject|customui|webextensions|richdata)', re.I)
SAFE_FUNCTIONS = frozenset('SUM SUMIF SUMIFS SUMPRODUCT COUNT COUNTA COUNTIF COUNTIFS AVERAGE AVERAGEIF '
                           'AVERAGEIFS ABS ROUND ROUNDUP ROUNDDOWN MIN MAX MEDIAN MODE STDEV STDEV.P '
                           'STDEV.S VAR VAR.P VAR.S IF IFS IFERROR IFNA AND OR NOT TRUE FALSE MATCH '
                           'XMATCH INDEX VLOOKUP XLOOKUP HLOOKUP LOOKUP SORT FILTER UNIQUE SEQUENCE '
                           'ROWS COLUMNS ROW COLUMN DATE YEAR MONTH DAY DAYS WEEKDAY TEXT LEFT RIGHT '
                           'MID LEN TRIM CONCAT CONCATENATE TEXTJOIN MOD INT FLOOR CEILING POWER SQRT '
                           'EXP LN LOG LOG10 SIGN SUBTOTAL SUMSQ'.split())
PDF_ACTIVE = frozenset('/A /AA /OpenAction /URI /JavaScript /JS /Launch /SubmitForm /ImportData /GoToR '
                       '/GoToE /EmbeddedFiles /EmbeddedFile /RichMedia /Movie /Sound /3D /AcroForm '
                       '/XFA /FileAttachment /Filespec /FDF /Rendition /Screen /Action /PieceInfo /GoTo /Named '
                       '/ResetForm /SetOCGState /Hide /Thread /Trans /Link'.split())


def reject():
    raise ValueError('invalid_output')


def apply_limits():
    for kind, cap in ((resource.RLIMIT_CPU, 15), (resource.RLIMIT_FSIZE, MAX_FILE),
                      (resource.RLIMIT_NOFILE, 64)):
        _, hard = resource.getrlimit(kind)
        limit = cap if hard == resource.RLIM_INFINITY else min(hard, cap)
        resource.setrlimit(kind, (limit, limit))
    if sys.platform.startswith('linux'):
        resource.setrlimit(resource.RLIMIT_AS, (1024 ** 3, 1024 ** 3))
        resource.setrlimit(resource.RLIMIT_NPROC, (16, 16))


def validate_csv(path):
    with path.open(encoding='utf-8-sig', newline='') as stream:
        for row in csv.reader(stream, strict=True):
            for cell in row:
                stripped = unicodedata.normalize('NFKC', cell).lstrip().lstrip('\ufeff').lstrip()
                if stripped.startswith(('=', '@')) or (stripped.startswith(('+', '-'))
                        and not NUMBER.fullmatch(stripped)):
                    reject()
                if ACTIVE_TEXT.search(stripped):
                    reject()


def validate_formula(formula):
    clean = re.sub(r'"(?:[^"]|"")*"', '""', formula)
    # Forbid external workbooks, DDE, add-ins and functions outside the
    # calculation allowlist. Quoted labels are not evaluated as expressions.
    if re.search(r'[\[\]|\\@{}]', clean):
        reject()
    for function in re.findall(r'([\w.]+)\s*\(', clean.upper()):
        if function.removeprefix('_XLFN.') not in SAFE_FUNCTIONS:
            reject()


def validate_xlsx(path):
    with zipfile.ZipFile(path) as workbook:
        entries = workbook.infolist()
        if len(entries) > 2000 or sum(entry.file_size for entry in entries) > 32 * 1024 * 1024:
            reject()
        names = set(workbook.namelist())
        if len(names) != len(entries) or '[Content_Types].xml' not in names or 'xl/workbook.xml' not in names:
            reject()
        for entry in entries:
            name = entry.filename
            member = PurePosixPath(name)
            if member.is_absolute() or '..' in member.parts or '\\' in name or XLSX_ACTIVE.search(name):
                reject()
            if entry.is_dir():
                continue
            if member.suffix.lower() in ('.png', '.jpeg', '.jpg'):
                if not name.startswith('xl/media/'):
                    reject()
                continue
            if not name.lower().endswith(('.xml','.rels')):
                reject()
            content = workbook.read(entry)
            if re.search(br'<!DOCTYPE|<!ENTITY', content, re.I) or b'\x00' in content:
                reject()
            doc = ET.fromstring(content)
            for node in doc.iter():
                kind = node.tag.rsplit('}', 1)[-1]
                if kind == 'Relationship':
                    target = node.get('Target', '')
                    if (node.get('TargetMode', 'Internal') != 'Internal' or not target
                            or re.search(r'[:\\%]|^//', target)):
                        reject()
                if kind in ('f', 'formula1', 'formula2', 'definedName') and node.text:
                    validate_formula(node.text)
                if kind in ('t', 'v') and node.text and ACTIVE_TEXT.search(unicodedata.normalize('NFKC', node.text)):
                    reject()
                if kind in ('externalReference','externalLink','webPr','externalData','oleObject','control','hyperlink'):
                    reject()


def validate_png(path):
    data = path.read_bytes()
    if not data.startswith(b'\x89PNG\r\n\x1a\n'):
        reject()
    chunks = [data[:8]]
    offset = 8
    saw_idat = False
    while offset + 12 <= len(data):
        count = struct.unpack_from('>I', data, offset)[0]
        kind = data[offset+4:offset+8]
        end = offset + 12 + count
        if end > len(data) or zlib.crc32(data[offset+4:end-4]) != struct.unpack_from('>I', data, end-4)[0]:
            reject()
        if offset == 8:
            if kind != b'IHDR' or count != 13:
                reject()
            width, height = struct.unpack_from('>II', data, offset+8)
            if not (0 < width <= 8192 and 0 < height <= 8192 and width * height <= 16_000_000):
                reject()
        if kind in (b'IHDR', b'PLTE', b'IDAT', b'IEND', b'tRNS', b'gAMA', b'sRGB', b'pHYs', b'cHRM', b'sBIT', b'bKGD'):
            chunks.append(data[offset:end])
        elif kind not in (b'tEXt', b'zTXt', b'iTXt', b'tIME', b'eXIf', b'iCCP'):
            reject()
        if kind == b'IDAT':
            saw_idat = True
        if kind == b'IEND':
            if not saw_idat or count or end != len(data):
                reject()
            path.write_bytes(b''.join(chunks))
            return
        offset = end
    reject()


def validate_pdf(path):
    # The protected runtime must supply this parser for PDF delivery.
    from pypdf import PdfReader
    from pypdf.generic import DictionaryObject, IndirectObject, ArrayObject

    with path.open('rb') as handle:
        pdf = PdfReader(handle, strict=True)
        if pdf.is_encrypted:
            reject()
        seen = set()
        pending = [pdf.trailer]
        objects = 0
        while pending:
            value = pending.pop()
            objects += 1
            if objects > 50000:
                reject()
            if isinstance(value, IndirectObject):
                identity = (value.idnum, value.generation)
                if identity in seen:
                    continue
                seen.add(identity)
                pending.append(value.get_object())
            elif isinstance(value, DictionaryObject):
                if set(value) & PDF_ACTIVE or value.get('/Type') in PDF_ACTIVE or value.get('/Subtype') in PDF_ACTIVE or value.get('/S') in PDF_ACTIVE:
                    reject()
                pending.extend(value.values())
            elif isinstance(value, ArrayObject):
                pending.extend(value)
        for page in pdf.pages:
            if ACTIVE_TEXT.search(page.extract_text() or ''):
                reject()


def check_outputs(directory):
    validators = {'.csv': validate_csv, '.xlsx': validate_xlsx, '.png': validate_png, '.pdf': validate_pdf}
    total = 0
    for index, path in enumerate(Path(directory).iterdir(), 1):
        if index > LIMIT_FILES:
            reject()
        info = path.lstat()
        validate = validators.get(path.suffix)
        if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or not validate or not (0 < info.st_size <= MAX_FILE):
            reject()
        total += info.st_size
        if total > MAX_TOTAL:
            reject()
        validate(path)


if __name__ == '__main__':
    try:
        apply_limits()
        if sys.argv[1] == 'run':
            sys.path.insert(0, str(Path(__file__).resolve().parent))
            source = sys.argv[2]
            sys.argv = [source]
            runpy.run_path(source, run_name='__main__')
        elif sys.argv[1] == 'check':
            check_outputs(sys.argv[2])
        else:
            reject()
    except BaseException:
        sys.exit(1)
