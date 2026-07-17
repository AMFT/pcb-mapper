# PCB Image Analysis Service Contract

PCB Mapper treats image understanding and geometry extraction as separate
services. A detector may use classical computer vision, a segmentation model,
or a vision-language model, but it must return the same normalized geometry.

## Input

`POST /v1/pcb/segment`

```json
{
  "image": "data:image/png;base64,...",
  "side": "top",
  "requested_layers": ["copper", "holes", "pads", "silkscreen", "outline"]
}
```

The image is already oriented exactly as shown in PCB Mapper. The service must
not mirror or rotate it. Implementations should accept PNG and may process the
image in overlapping tiles.

## Output

Coordinates and dimensions must be normalized to the range `0..1` relative to
the transmitted image.

```json
{
  "image_visible": true,
  "reason": "",
  "image_width": 2048,
  "image_height": 1536,
  "holes": [
    { "x": 0.25, "y": 0.4, "type": "via", "label": "V1", "confidence": 0.95 }
  ],
  "pads": [
    { "x": 0.3, "y": 0.4, "w": 0.02, "h": 0.01, "label": "U1.1", "confidence": 0.91 }
  ],
  "traces": [
    {
      "points": [{ "x": 0.3, "y": 0.4 }, { "x": 0.6, "y": 0.7 }],
      "width": 0.004,
      "label": "N1",
      "confidence": 0.82
    }
  ],
  "silkscreen": [
    { "text": "U1", "x": 0.32, "y": 0.35, "angle": 0, "confidence": 0.88 }
  ],
  "outline": [
    { "x": 0.02, "y": 0.03 },
    { "x": 0.98, "y": 0.03 },
    { "x": 0.98, "y": 0.97 },
    { "x": 0.02, "y": 0.97 }
  ],
  "notes": []
}
```

## Segmentation extension

A trained service may additionally return lossless masks using COCO RLE. These
fields are optional because PCB Mapper can already consume vector geometry.

```json
{
  "masks": {
    "copper": { "format": "coco-rle", "size": [1536, 2048], "counts": "..." },
    "silkscreen": { "format": "coco-rle", "size": [1536, 2048], "counts": "..." }
  }
}
```

The future segmentation worker will vectorize masks into traces before sending
the canonical response to the browser. The chat model remains a reviewer and
annotation layer rather than the source of pixel geometry.
