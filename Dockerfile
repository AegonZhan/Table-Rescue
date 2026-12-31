FROM node:24-slim
LABEL io.modelcontextprotocol.server.name="io.github.AegonZhan/table-rescue"

WORKDIR /app

RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates python3 python3-venv \
    && apt-get clean \
    && rm -rf /var/lib/apt/lists/*

COPY requirements.txt /app/
RUN python3 -m venv /opt/venv \
    && /opt/venv/bin/python -m pip install --no-cache-dir -r requirements.txt

ENV PYTHON_BIN=/opt/venv/bin/python
COPY . /app
RUN chmod -R a-w /app
USER node

RUN test -r mcp/server.mjs && test -w /tmp \
    && "$PYTHON_BIN" -I -B -c "import pdfplumber; from pypdf import PdfReader"

CMD ["node", "mcp/server.mjs"]
