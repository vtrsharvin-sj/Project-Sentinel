FROM python:3.11-slim
LABEL sentinel.role="load"
WORKDIR /srv
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt
COPY app ./app
ENV PYTHONUNBUFFERED=1 TARGET_URL=http://gateway:8000 LOAD_RATE_RPS=20
EXPOSE 9000
CMD ["python", "-m", "app.loadgen"]
