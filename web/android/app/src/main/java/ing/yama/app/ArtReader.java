package ing.yama.app;

/**
 * The art read in the app, whichever runtime runs it: OrtEmbedder (an `.onnx` art graph, which warps
 * the card itself, on ONNX Runtime's CPU) or LiteRtEmbedder (a `.tflite` network on the NPU, GPU or
 * CPU, the warp done by CardWarp). NativeFinder hands either the card's crop of a frame.
 */
interface ArtReader extends AutoCloseable {

    /**
     * The embedding of the card at `quad` (x0, y0, … in scene pixels) in an RGBA `scene` of w × h, for
     * these frame cuts (null: every cut), all rows × dim of it (rows a cut it wasn't asked for are zeros).
     */
    float[] embed(byte[] scene, int w, int h, float[] quad, long[] cuts) throws Exception;

    /** The last embedding's rows (frame cuts) and their length. */
    int rows();

    int dim();

    /** Where it runs, and every tier tried. */
    AcceleratorStatus status();

    @Override
    void close();
}
