# SAM 2 Automatic Mask Contract

PCB Mapper can proxy optional automatic mask generation through
`POST /api/sam2/automask`. The configured SAM 2 service should expose
`POST /v1/sam2/automask` and accept:

```json
{
  "image": "data:image/png;base64,...",
  "options": {
    "points_per_side": 24,
    "pred_iou_thresh": 0.86,
    "stability_score_thresh": 0.92,
    "min_mask_region_area": 64,
    "max_masks": 384
  }
}
```

The response should use image coordinates and uncompressed or COCO RLE masks:

```json
{
  "image_width": 2048,
  "image_height": 1536,
  "masks": [
    {
      "id": "mask-1",
      "segmentation": { "size": [1536, 2048], "counts": [123, 45] },
      "bbox": [120, 80, 240, 64],
      "area": 9374,
      "predicted_iou": 0.94,
      "stability_score": 0.97
    }
  ]
}
```

The service must cap the response at `max_masks`, sort masks by quality, and
avoid logging image data or bearer tokens. Until the endpoint is deployed, PCB
Mapper reports `fallback: hierarchical-feature-maps` and continues with its
local coarse-to-fine probability maps.
