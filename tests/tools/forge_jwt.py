#!/usr/bin/env python3
"""Forge test JWTs for TC-05 (HS256, demo secret). Usage:
   forge_jwt.py <valid|expired|badsig|none> [role] [studentId]
Only for the local classroom environment; the secret is the compose default."""
import base64, hashlib, hmac, json, os, sys, time

def b64(b): return base64.urlsafe_b64encode(b).rstrip(b"=").decode()

kind = sys.argv[1]
role = sys.argv[2] if len(sys.argv) > 2 else "Student"
student = sys.argv[3] if len(sys.argv) > 3 else "STU-0001"
secret = os.environ.get("JWT_SECRET", "abc-university-jwt-secret-2026")
now = int(time.time())
claims = {"userId": "forged", "username": "forged", "role": role, "studentId": student,
          "iat": now, "exp": now + 3600}
alg = "HS256"
if kind == "expired":
    claims["iat"], claims["exp"] = now - 7200, now - 3600
if kind == "badsig":
    secret = "not-the-real-secret"
if kind == "none":
    alg = "none"
head = b64(json.dumps({"alg": alg, "typ": "JWT"}, separators=(",", ":")).encode())
body = b64(json.dumps(claims, separators=(",", ":")).encode())
if alg == "none":
    print(f"{head}.{body}.")
else:
    sig = hmac.new(secret.encode(), f"{head}.{body}".encode(), hashlib.sha256).digest()
    print(f"{head}.{body}.{b64(sig)}")
