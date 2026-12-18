FROM python:3.11-slim

ENV PYTHONDONTWRITEBYTECODE=1
ENV PYTHONUNBUFFERED=1
ENV HOST=0.0.0.0
ENV PORT=8000
ENV HOME=/home/app

WORKDIR /app

RUN addgroup --system --gid 10001 app \
 && adduser --system --uid 10001 --ingroup app --home /home/app app

COPY requirements.txt ./
RUN --mount=type=cache,id=shadow-trader-pip,target=/root/.cache/pip \
    pip install --upgrade "pip>=26.2.0" "setuptools>=84.1.0" \
 && pip install -r requirements.txt

COPY --chown=app:app . .
RUN chown -R app:app /app /home/app

USER app
EXPOSE 8000

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD ["python", "-c", "import os, sys, urllib.request; port = os.getenv('PORT', '8000'); r = urllib.request.urlopen(f'http://127.0.0.1:{port}/health', timeout=4); sys.exit(0 if r.status == 200 else 1)"]

CMD ["python", "run_server.py"]
