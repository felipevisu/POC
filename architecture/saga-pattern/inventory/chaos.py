from fastapi import HTTPException, Request


def chaos(request: Request):
    """Failure injection: a caller sending `X-Fail: 1` gets a 503 before the handler does anything."""
    if request.headers.get("x-fail"):
        raise HTTPException(503, f"simulated failure in {request.app.title}")
