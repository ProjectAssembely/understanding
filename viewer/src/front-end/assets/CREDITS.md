# Bundled media

## Sounds (the daytime background sound)

Both recordings are CC0 1.0 (public domain). No attribution is required; we credit the recordists
to thank them.

| File | Recording | Recordist | Licence | Changes |
|---|---|---|---|---|
| `sounds/forest-birds.mp3` | [Forest quiet atmosphere with some birds](https://freesound.org/s/414098/) | [felix.blume](https://freesound.org/people/felix.blume/) | [CC0 1.0](https://creativecommons.org/publicdomain/zero/1.0/) | 92 s cut (from 0:01 of the 80 Hz high-passed loop in [funcoder/omarchy-ambient](https://github.com/funcoder/omarchy-ambient), itself cut from 0:01–3:09 of the original), high-passed at 280 Hz to take out the low rush, levelled to -24 LUFS, 64 kb/s MP3 |
| `sounds/brook.mp3` | [Small brook, stream, water sound](https://freesound.org/people/SamsterBirdies/sounds/584269/) | [SamsterBirdies](https://freesound.org/people/SamsterBirdies/) | [CC0 1.0](https://creativecommons.org/publicdomain/zero/1.0/) | first 62 s of the prepared copy in the Leminno ambient-sounds library (sha256 63b81431…), high-passed at 120 Hz, levelled to -24 LUFS, 56 kb/s MP3 |

They loop in the browser with equal-power crossfades (`viewer/src/front-end/ambient.ts`).

## Sky fog shader

The drifting fog in the sky (`skyMesh` in `viewer/src/front-end/sky.ts`) is adapted from the FOG effect
of [Vanta.js](https://github.com/tengbao/vanta) by Teng Bao, which follows chapter 13 of
[The Book of Shaders](https://thebookofshaders.com/13/) by Patricio Gonzalez Vivo, with value noise
after [Morgan McGuire](https://www.shadertoy.com/view/4dS3Wd). Changes: slowed right down, tinted to
the map's day and night skies, blended over the sky's own fade, five octaves instead of six.

Vanta.js is released under the MIT License:

> Copyright (c) 2018 Teng Bao
>
> Permission is hereby granted, free of charge, to any person obtaining a copy of this software and
> associated documentation files (the "Software"), to deal in the Software without restriction,
> including without limitation the rights to use, copy, modify, merge, publish, distribute,
> sublicense, and/or sell copies of the Software, and to permit persons to whom the Software is
> furnished to do so, subject to the following conditions:
>
> The above copyright notice and this permission notice shall be included in all copies or
> substantial portions of the Software.
>
> THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT
> NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND
> NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES
> OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN
> CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.
