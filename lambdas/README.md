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

Files have no fixed expiry: the bucket's only lifecycle rule clears out abandoned multipart uploads after a day. If you add an expiry rule again, set `EXPIRY_DAYS` on both Lambdas to match so pages show an "Available until" date.
