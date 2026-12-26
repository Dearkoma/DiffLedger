import java.lang.reflect.InvocationTargetException;
import java.lang.reflect.Method;
import java.net.URL;
import java.net.URLClassLoader;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

import javax.tools.JavaCompiler;
import javax.tools.ToolProvider;

public class Sidecar {
    public static void main(String[] args) {
        List<Object> sideEffects = new ArrayList<>();
        try {
            if (args.length < 2) throw new IllegalArgumentException("usage: Sidecar <source> <exportName> [typed args...]");
            String module = args[0];
            String exportName = args[1];
            Object[] callArgs = new Object[args.length - 2];
            for (int i = 2; i < args.length; i++) callArgs[i - 2] = decodeArg(args[i]);

            Path output = Files.createTempDirectory("impactdiff-java-");
            JavaCompiler compiler = ToolProvider.getSystemJavaCompiler();
            if (compiler == null) throw new IllegalStateException("a JDK with javac is required");
            int compiled = compiler.run(null, null, null, "-d", output.toString(), module);
            if (compiled != 0) throw new IllegalStateException("target compilation failed with exit code " + compiled);

            String fileName = Path.of(module).getFileName().toString();
            String className = fileName.endsWith(".java") ? fileName.substring(0, fileName.length() - 5) : fileName;
            try (URLClassLoader loader = new URLClassLoader(new URL[] { output.toUri().toURL() })) {
                Class<?> target = Class.forName(className, true, loader);
                Method method = null;
                for (Method candidate : target.getMethods()) {
                    if (candidate.getName().equals(exportName) && candidate.getParameterCount() == callArgs.length) {
                        method = candidate;
                        break;
                    }
                }
                if (method == null) throw new NoSuchMethodException("export " + exportName + " is not a method with " + callArgs.length + " parameters");
                Class<?>[] parameterTypes = method.getParameterTypes();
                for (int i = 0; i < callArgs.length; i++) callArgs[i] = coerce(callArgs[i], parameterTypes[i]);
                Object value = method.invoke(null, callArgs);
                Map<String, Object> payload = new LinkedHashMap<>();
                payload.put("ok", true);
                payload.put("value", value);
                payload.put("sideEffects", sideEffects);
                System.out.println(json(payload));
            }
        } catch (Throwable error) {
            Throwable actual = error instanceof InvocationTargetException && error.getCause() != null ? error.getCause() : error;
            Map<String, Object> detail = new LinkedHashMap<>();
            detail.put("name", actual.getClass().getSimpleName());
            detail.put("message", actual.getMessage() == null ? actual.toString() : actual.getMessage());
            Map<String, Object> payload = new LinkedHashMap<>();
            payload.put("ok", false);
            payload.put("error", detail);
            payload.put("sideEffects", sideEffects);
            System.out.println(json(payload));
        }
    }

    private static Object decodeArg(String value) {
        if (value.startsWith("n:")) {
            String number = value.substring(2);
            return number.contains(".") ? (Object) Double.parseDouble(number) : (Object) Long.parseLong(number);
        }
        if (value.startsWith("s:")) return value.substring(2);
        if (value.startsWith("b:")) return Boolean.parseBoolean(value.substring(2));
        if (value.equals("z:null")) return null;
        throw new IllegalArgumentException("unsupported argument encoding: " + value);
    }

    private static Object coerce(Object value, Class<?> type) {
        if (value == null) return null;
        if (type == int.class || type == Integer.class) return ((Number) value).intValue();
        if (type == long.class || type == Long.class) return ((Number) value).longValue();
        if (type == double.class || type == Double.class) return ((Number) value).doubleValue();
        if (type == String.class) return String.valueOf(value);
        if (type == boolean.class || type == Boolean.class) return (Boolean) value;
        throw new IllegalArgumentException("unsupported parameter type: " + type.getName());
    }

    private static String json(Object value) {
        if (value == null) return "null";
        if (value instanceof String text) return "\"" + escape(text) + "\"";
        if (value instanceof Number || value instanceof Boolean) return String.valueOf(value);
        if (value instanceof Map<?, ?> map) {
            StringBuilder builder = new StringBuilder("{");
            boolean first = true;
            for (Map.Entry<?, ?> entry : map.entrySet()) {
                if (!first) builder.append(',');
                first = false;
                builder.append('"').append(escape(String.valueOf(entry.getKey()))).append("\":").append(json(entry.getValue()));
            }
            return builder.append('}').toString();
        }
        if (value instanceof Iterable<?> items) {
            StringBuilder builder = new StringBuilder("[");
            boolean first = true;
            for (Object item : items) {
                if (!first) builder.append(',');
                first = false;
                builder.append(json(item));
            }
            return builder.append(']').toString();
        }
        return "\"" + escape(String.valueOf(value)) + "\"";
    }

    private static String escape(String text) {
        return text.replace("\\", "\\\\").replace("\"", "\\\"").replace("\n", "\\n").replace("\r", "\\r").replace("\t", "\\t");
    }
}
