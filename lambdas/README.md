# Lambdas

Source for the API at `api.dashfiles.co` (API Gateway `dashfiles-api`, eu-north-1). Runtime: Node.js 22, AWS SDK v3 from the runtime.

| Function | Route | Source |
| --- | --- | --- |
| `dashfiles-upload` | `POST /upload` | `../upload.lambda` |
| `dashfiles-retrieve` | `GET /f/{fileId}` | `retrieve/index.mjs` |
| `dashfiles-admin` | `/f/admin/{proxy+}` | `admin/index.mjs` |

## Deploying `dashfiles-retrieve`

The page inlines the site stylesheet, so bundle it with the code:

```sh
cd lambdas/retrieve && cp ../../assets/df.css . && zip -j retrieve.zip index.mjs df.css && rm df.css
```

## Retention

The bucket's `AutoDelete` lifecycle rule removes objects 30 days after upload. `EXPIRY_DAYS` on both Lambdas must match it, because pages show "Available until" dates from it.
