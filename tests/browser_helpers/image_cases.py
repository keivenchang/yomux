"""Small decoded browser images used to compare editor behavior across formats."""

PNG = ('data:image/png;base64,'
       'iVBORw0KGgoAAAANSUhEUgAAABgAAAAQCAIAAACDRijCAAAAL0lEQVR4nGNc8ViIgRqAiSqmUNMgFjR+dVIokTpb561G5g4+r40aNKINYhy+mRYArccGWwazbjgAAAAASUVORK5CYII=')
JPEG = ('data:image/jpeg;base64,'
        '/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAYEBQYFBAYGBQYHBwYIChAKCgkJChQODwwQFxQYGBcUFhYaHSUfGhsjHBYWICwgIyYnKSopGR8tMC0oMCUoKSopGR8tMC0oMCUoKSj/2wBDAQcHBwoIChMKChMoGhYaKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCj/wAARCAAQABgDASIAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9oADAMBAAIRAxEAPwDp/iBr914c0aG7so4JJHuFiImUkYKsexHPyivP/wDhaWt/8+um/wDft/8A4uvQPiBoF14j0aG0spII5EuFlJmYgYCsOwPPzCvP/wDhVut/8/Wm/wDfx/8A4ivjMg/sX6mvr3Lz3e+9uh5sua+h6B8P9fuvEejTXd7HBHIlw0QEKkDAVT3J5+Y0UfD/AEC68OaNNaXskEkj3DSgwsSMFVHcDn5TRXyua+w+uVPq1uS+ltrFLbU//9k=')
GIF = ('data:image/gif;base64,'
       'R0lGODdhGAAQAIEAAKjjEiNFZwAAAAAAACwAAAAAGAAQAEAIPQABCBxIsKDBgwACKFzIkCFCgQ0jLnyYUGJEihgzVrTo8CHHhhpDihz5sSPCkhM9ogxAcSVLlShHypwpMCAAOw==')
WEBP = ('data:image/webp;base64,'
        'UklGRqoAAABXRUJQVlA4IJ4AAAAwBQCdASoYABAALk02m02hJCQkBABMS2AE6ZQjubyWgAfYBLgHAAcoAC6DLt/5hL7WAAD+9wyeHkXo5yVQZfhTtuBCeIEu/x6qbqQZ9ZEjeMB/9kB0v33pl15/8Nf+zjdfSA6Pb+xrYdD/4Nf9nJJ8DUYv8ix5Cb663vxImkUTA6l63zsyF7VGmsvi/f2W/vrs/lrQTnpj2n54k5MAAA==')
SVG = ('data:image/svg+xml;base64,'
       'PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHdpZHRoPSIyNCIgaGVpZ2h0PSIxNiI+PHJlY3Qgd2lkdGg9IjI0IiBoZWlnaHQ9IjE2IiBmaWxsPSIjYTFlMzEyIi8+PHBhdGggZD0iTTUgM2gxNHYxMEg1eiIgZmlsbD0iIzIzNDU2NyIvPjwvc3ZnPg==')

IMAGE_FORMATS = (
    ('png', PNG),
    # One JPEG case: a .jpeg spelling would carry the same data URI bytes through the same code.
    ('jpg', JPEG),
    ('gif', GIF),
    ('webp', WEBP),
    ('svg', SVG),
)

# Editor code never branches on raster type: png stands for jpg, gif and webp there, and svg is
# the vector case. The raw image viewer does branch on extension, so its tests keep every format.
EDITOR_IMAGE_FORMATS = tuple((name, data_uri) for name, data_uri in IMAGE_FORMATS if name in ('png', 'svg'))

MARKDOWN_IMAGE_FORMATS = tuple((name, 'x.svg' if name == 'svg' else data_uri)
                              for name, data_uri in EDITOR_IMAGE_FORMATS)

INLINE_SVG = '<svg xmlns="http://www.w3.org/2000/svg" width="24" height="16"><rect width="24" height="16" fill="#a8e312"/><path d="M5 3h14v10H5z" fill="#234567"/></svg>'
