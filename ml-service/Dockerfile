# Relay ML service (FastAPI + scikit-learn + sentence-transformers MiniLM) for Render.
FROM python:3.11-slim

WORKDIR /app
ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    PIP_NO_CACHE_DIR=1 \
    HF_HOME=/opt/hf-cache

# CPU-only PyTorch keeps the image much smaller than the default CUDA wheel.
COPY requirements.txt ./
RUN pip install --no-cache-dir --upgrade pip \
  && pip install --no-cache-dir torch --index-url https://download.pytorch.org/whl/cpu \
  && pip install --no-cache-dir -r requirements.txt

# Bake the embedding model into the image so cold starts don't depend on Hugging Face.
ARG EMBEDDING_MODEL=sentence-transformers/all-MiniLM-L6-v2
RUN python -c "from sentence_transformers import SentenceTransformer; SentenceTransformer('${EMBEDDING_MODEL}')"

COPY app ./app
COPY models ./models

RUN useradd --create-home --uid 10001 appuser \
  && chown -R appuser:appuser /app /opt/hf-cache
USER appuser

# Render injects PORT (default 10000); locally the service falls back to 8000.
# HF_HUB_OFFLINE makes startup use the baked model without calling Hugging Face.
ENV ML_MODELS_DIR=/app/models \
    HF_HUB_OFFLINE=1
EXPOSE 8000
CMD ["sh", "-c", "exec uvicorn app.main:app --host 0.0.0.0 --port ${PORT:-8000}"]
