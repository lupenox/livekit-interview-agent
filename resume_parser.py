"""Resume text extraction and cleanup for pasted text, .txt, .md, and .pdf files."""

from __future__ import annotations

import io
import logging
from pathlib import Path
import re

from pypdf import PdfReader

# Keep pypdf's internal parser warnings from polluting CLI stderr JSON output.
logging.getLogger("pypdf").setLevel(logging.ERROR)

SUPPORTED_EXTENSIONS: frozenset[str] = frozenset({".pdf", ".txt", ".md"})
DEFAULT_MAX_CHARS = 12_000


def _clean_text(raw: str) -> str:
    """Normalize line endings, trim noisy whitespace, and collapse excessive blank lines."""
    normalized = raw.replace("\r\n", "\n").replace("\r", "\n")
    cleaned_lines = [re.sub(r"[ \t]+", " ", line).strip() for line in normalized.split("\n")]
    collapsed = re.sub(r"\n{3,}", "\n\n", "\n".join(cleaned_lines))
    return collapsed.strip()


def _extract_pdf_bytes(file_bytes: bytes) -> str:
    if not file_bytes:
        raise ValueError("Uploaded PDF resume is empty.")
    try:
        reader = PdfReader(io.BytesIO(file_bytes))
        if reader.is_encrypted:
            decrypt_status = reader.decrypt("")
            if not decrypt_status:
                raise ValueError(
                    "Encrypted PDF resumes are not supported. "
                    "Please upload an unlocked PDF or paste your resume text."
                )
        page_texts = [(page.extract_text() or "") for page in reader.pages]
    except ValueError:
        raise
    except Exception as exc:
        raise ValueError(f"Could not read PDF resume: {exc}") from exc

    cleaned = _clean_text("\n\n".join(page_texts))
    if not cleaned:
        raise ValueError(
            "No readable text could be extracted from the PDF (it may be scanned or image-only). "
            "Please paste your resume text instead."
        )
    return cleaned


def _extract_text_bytes(file_bytes: bytes) -> str:
    if b"\x00" in file_bytes:
        raise ValueError("Uploaded text/markdown resume appears to be a binary file.")
    try:
        decoded = file_bytes.decode("utf-8-sig")
    except UnicodeDecodeError as exc:
        raise ValueError(
            "Could not decode resume file as UTF-8 text. Please save as UTF-8 or paste the text."
        ) from exc
    return _clean_text(decoded)


def extract_resume_text(
    raw_text: str | None = None,
    file_bytes: bytes | None = None,
    filename: str | None = None,
    max_chars: int = DEFAULT_MAX_CHARS,
) -> str:
    """Extract, clean, and length-cap resume text from pasted input and/or uploaded bytes.

    Supports plain pasted text, `.txt`, `.md` (UTF-8), and `.pdf` (via `pypdf`).
    Raises `ValueError` for unsupported file extensions, corrupt/encrypted PDFs,
    or invalid `max_chars`.
    """
    if max_chars <= 0:
        raise ValueError("max_chars must be a positive integer.")

    parts: list[str] = []

    if file_bytes is not None:
        if not filename or not filename.strip():
            raise ValueError(
                "A filename with a supported extension (.pdf, .txt, .md) is required "
                "when uploading resume file bytes."
            )
        suffix = Path(filename.strip()).suffix.lower()
        if suffix not in SUPPORTED_EXTENSIONS:
            supported = ", ".join(sorted(SUPPORTED_EXTENSIONS))
            raise ValueError(
                f"Unsupported resume file type '{suffix or '(none)'}'. "
                f"Supported formats: {supported}."
            )
        if suffix == ".pdf":
            parts.append(_extract_pdf_bytes(file_bytes))
        else:
            extracted = _extract_text_bytes(file_bytes)
            if extracted:
                parts.append(extracted)

    if raw_text:
        cleaned_raw = _clean_text(raw_text)
        if cleaned_raw:
            parts.append(cleaned_raw)

    combined = _clean_text("\n\n".join(parts))
    if len(combined) > max_chars:
        combined = combined[:max_chars].rstrip()
    return combined
