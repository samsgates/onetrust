# syntax=docker/dockerfile:1.7
FROM python:3.13-slim-bookworm
ENV PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1 PIP_NO_CACHE_DIR=1
WORKDIR /app
COPY services/intelligence/requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt && useradd --system --uid 10001 app
COPY services/intelligence/app ./app
USER 10001
EXPOSE 8090
HEALTHCHECK --interval=15s --timeout=3s CMD sh -c 'python -c "import os,urllib.request,sys; sys.exit(0 if urllib.request.urlopen(f\"http://127.0.0.1:{os.environ.get(\x27PORT\x27,\x278090\x27)}/healthz\").status==200 else 1)"'
CMD ["sh", "-c", "exec uvicorn app.main:app --host 0.0.0.0 --port \"${PORT:-8090}\" --workers 1 --no-server-header"]
