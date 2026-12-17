# Imagen para AWS Lambda (contenedor). Construir desde la RAÍZ del repo:
#   docker build --platform linux/amd64 --provenance=false -f back/Dockerfile -t rappi-availability-api .
FROM public.ecr.aws/lambda/python:3.13

COPY back/requirements-lambda.txt ./
RUN pip install --no-cache-dir -r requirements-lambda.txt

COPY back/app ./app
COPY data/raw ./data/raw

# Los CSV viajan en la imagen; la caché del ETL se desactiva (filesystem de solo lectura).
# Las API keys (GEMINI_API_KEY, GROQ_API_KEY) y CORS_ORIGINS se configuran como variables de la Lambda.
ENV DATA_DIR=/var/task/data/raw \
    ETL_CACHE=0

CMD ["app.lambda_handler.handler"]
