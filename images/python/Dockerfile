FROM python:3.13-alpine
RUN pip install --no-cache-dir --root-user-action ignore fastapi uvicorn jinja2 python-multipart flask
COPY runners/uksnap_python.py /opt/uksnap/
