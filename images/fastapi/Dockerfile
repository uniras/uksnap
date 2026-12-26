FROM python:3.13-alpine
RUN pip install --no-cache-dir --root-user-action ignore fastapi uvicorn jinja2 python-multipart
COPY runners/uksnap_fastapi.py /opt/uksnap/
