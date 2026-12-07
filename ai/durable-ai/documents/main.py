"""Documents service: stores uploaded files on disk. The workflow only keeps the id, never the bytes."""
import uuid
from pathlib import Path

from fastapi import FastAPI, HTTPException, Request, Response

app = FastAPI(title="documents")

DIR = Path("/data")
DIR.mkdir(exist_ok=True)
ALLOWED = {"image/png", "image/jpeg", "image/webp", "image/gif", "application/pdf"}  # what Claude can read
MAX_BYTES = 5 * 1024 * 1024


@app.post("/documents", status_code=201)
async def upload(request: Request):
    """Body is the raw file; Content-Type says what it is."""
    media_type = request.headers.get("content-type", "")
    if media_type not in ALLOWED:
        raise HTTPException(415, f"send one of {sorted(ALLOWED)}")
    data = await request.body()
    if not data or len(data) > MAX_BYTES:
        raise HTTPException(413, "file empty or larger than 5 MB")
    doc_id = str(uuid.uuid4())
    (DIR / doc_id).write_bytes(data)
    (DIR / f"{doc_id}.type").write_text(media_type)
    return {"id": doc_id}


@app.get("/documents/{doc_id}")
def download(doc_id: str):
    try:
        uuid.UUID(doc_id)  # also blocks path traversal
        return Response((DIR / doc_id).read_bytes(), media_type=(DIR / f"{doc_id}.type").read_text())
    except (ValueError, FileNotFoundError):
        raise HTTPException(404, "document not found")
