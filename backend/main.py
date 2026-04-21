"""
main.py  –  RouterDash FastAPI backend
Serves the frontend and exposes the community endpoint map API.
Never receives or stores router credentials or IPs.
"""

import os
import re
from fastapi import FastAPI, Request, HTTPException
from fastapi.responses import HTMLResponse, FileResponse
from fastapi.staticfiles import StaticFiles
from fastapi.middleware.cors import CORSMiddleware
from pydantic import BaseModel, field_validator
from slowapi import Limiter, _rate_limit_exceeded_handler
from slowapi.util import get_remote_address
from slowapi.errors import RateLimitExceeded
from database import (
    get_verified_endpoints,
    get_pending_endpoints,
    submit_endpoints,
    get_stats,
)

# ── App setup ─────────────────────────────────────────────────────────────────
limiter = Limiter(key_func=get_remote_address)
app = FastAPI(title="RouterDash", docs_url=None, redoc_url=None)
app.state.limiter = limiter
app.add_exception_handler(RateLimitExceeded, _rate_limit_exceeded_handler)

app.add_middleware(
    CORSMiddleware,
    allow_origins=["https://routerdash.duckdns.org", "http://localhost:8000"],
    allow_methods=["GET", "POST"],
    allow_headers=["*"],
)

STATIC_DIR   = os.path.join(os.path.dirname(__file__), "static")
TEMPLATE_DIR = os.path.join(os.path.dirname(__file__), "templates")

app.mount("/static", StaticFiles(directory=STATIC_DIR), name="static")

# ── Models ────────────────────────────────────────────────────────────────────
VALID_PATH = re.compile(r'^/[a-zA-Z0-9/_\-\.]{1,199}$')
VALID_MODEL = re.compile(r'^[a-zA-Z0-9\-_\. ]{1,80}$')

class EndpointSubmission(BaseModel):
    model:    str
    firmware: str = ""
    paths:    list[str]

    @field_validator("model")
    @classmethod
    def validate_model(cls, v):
        v = v.strip()
        if not VALID_MODEL.match(v):
            raise ValueError("Invalid model string")
        return v

    @field_validator("paths")
    @classmethod
    def validate_paths(cls, v):
        cleaned = []
        for p in v:
            p = p.strip()
            if VALID_PATH.match(p):
                cleaned.append(p)
        if not cleaned:
            raise ValueError("No valid paths provided")
        if len(cleaned) > 100:
            raise ValueError("Too many paths")
        return cleaned

    @field_validator("firmware")
    @classmethod
    def validate_firmware(cls, v):
        return v.strip()[:80] if v else ""


# ── Routes ────────────────────────────────────────────────────────────────────

@app.get("/", response_class=HTMLResponse)
async def index():
    path = os.path.join(TEMPLATE_DIR, "index.html")
    with open(path) as f:
        return f.read()


@app.get("/api/map/{model}")
@limiter.limit("60/minute")
async def get_map(request: Request, model: str, firmware: str = ""):
    """
    Returns verified endpoint map for a router model.
    Browser calls this first — if verified map exists, skip discovery.
    """
    model = model.strip()
    if not VALID_MODEL.match(model):
        raise HTTPException(status_code=400, detail="Invalid model")

    verified = get_verified_endpoints(model, firmware)
    pending  = get_pending_endpoints(model)

    return {
        "model":    model,
        "firmware": firmware,
        "verified": verified,
        "pending":  pending,
        "has_verified": len(verified) > 0,
    }


@app.post("/api/confirm")
@limiter.limit("10/minute")
async def confirm_endpoints(request: Request, body: EndpointSubmission):
    """
    Receives a user's confirmed working endpoints.
    Only stores: model name, firmware string, API path strings.
    Never receives credentials, router IP, or any personal data.
    """
    client_ip = get_remote_address(request)
    result = submit_endpoints(
        model=body.model,
        firmware=body.firmware,
        paths=body.paths,
        client_ip=client_ip,
    )
    return result


@app.get("/api/stats")
@limiter.limit("30/minute")
async def stats(request: Request):
    """Public community stats."""
    return get_stats()


@app.get("/health")
async def health():
    return {"status": "ok"}
