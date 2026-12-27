FROM python:3.11-slim

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    HOME=/home/user \
    HF_HOME=/home/user/.cache/huggingface \
    INDEX_ROOT=/home/user/faiss_index \
    HOST=0.0.0.0 \
    PORT=7860

RUN useradd -m -u 1000 user
WORKDIR /home/user/app

COPY --chown=user:user requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt

COPY --chown=user:user backend.py .
RUN mkdir -p /home/user/faiss_index && chown -R user:user /home/user

USER user
EXPOSE 7860

CMD ["python", "backend.py"]
