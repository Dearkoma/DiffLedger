import java.util.LinkedHashMap;
import java.util.Map;

public class Price {
    public static Map<String, Object> getPrice(int id) {
        String variant = "changed".equals(System.getenv("VARIANT")) ? "changed" : "baseline";
        if (id < 0) throw new IllegalArgumentException("invalid id");
        if (id == 0) throw new IllegalStateException(variant.equals("changed") ? "unknown product v2" : "unknown product");
        Map<String, Object> result = new LinkedHashMap<>();
        result.put("id", id);
        result.put("price", variant.equals("changed") ? 120 : 100);
        return result;
    }
}
