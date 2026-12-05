FROM python:3.11-slim
LABEL sentinel.managed="true" sentinel.service="orders-api"
WORKDIR /srv
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt
COPY app ./app
# Bad deployment mode: docker build --build-arg FAULTY=1 -t orders-api:faulty .
# (can also be set at run time with -e FAULTY=1)
ARG FAULTY=0
ENV FAULTY=$FAULTY PYTHONUNBUFFERED=1
EXPOSE 8000
HEALTHCHECK --interval=10s --timeout=3s --retries=3 CMD python -c "import urllib.request;urllib.request.urlopen('http://127.0.0.1:8000/health',timeout=2)"
CMD ["uvicorn", "app.main:get_app", "--factory", "--host", "0.0.0.0", "--port", "8000"]
