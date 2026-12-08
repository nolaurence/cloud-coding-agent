package cn.nolaurence.proxy.agent.workspace;

import cn.nolaurence.proxy.agent.protocol.model.FileGitModels;
import org.springframework.stereotype.Service;

import java.io.ByteArrayInputStream;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Comparator;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.regex.Matcher;
import java.util.regex.Pattern;
import java.util.zip.ZipEntry;
import java.util.zip.ZipInputStream;

/**
 * 对应 apps/server/src/documentPreview.ts，零外部库解析 DOCX / XLSX / PPTX 预览。
 */
@Service
public class DocumentPreviewService {

    private static final Pattern PARAGRAPH_PATTERN = Pattern.compile("<w:p(?:\\s[^>]*)?>([\\s\\S]*?)</w:p>");
    private static final Pattern SI_PATTERN = Pattern.compile("<si(?:\\s[^>]*)?>([\\s\\S]*?)</si>");
    private static final Pattern SHEET_PATTERN = Pattern.compile("<sheet\\b[^>]*\\bname=\"([^\"]+)\"[^>]*\\br:id=\"([^\"]+)\"[^>]*/>");
    private static final Pattern REL_PATTERN = Pattern.compile("<Relationship\\b[^>]*\\bId=\"([^\"]+)\"[^>]*\\bTarget=\"([^\"]+)\"[^>]*/>");
    private static final Pattern ROW_PATTERN = Pattern.compile("<row\\b[^>]*>([\\s\\S]*?)</row>");
    private static final Pattern CELL_PATTERN = Pattern.compile("<c\\b([^>]*)>([\\s\\S]*?)</c>");
    private static final Pattern CELL_TYPE_PATTERN = Pattern.compile("\\bt=\"([^\"]+)\"");
    private static final Pattern CELL_REF_PATTERN = Pattern.compile("\\br=\"([A-Z]+\\d+)\"");
    private static final Pattern SLIDE_NAME_PATTERN = Pattern.compile("^ppt/slides/slide(\\d+)\\.xml$");

    private final WorkspaceFileService fileService;

    public DocumentPreviewService(WorkspaceFileService fileService) {
        this.fileService = fileService;
    }

    public Object preview(String projectRoot, String relativePath) {
        int dot = relativePath.lastIndexOf('.');
        String ext = dot >= 0 ? relativePath.substring(dot).toLowerCase(Locale.ROOT) : "";
        if (!".docx".equals(ext) && !".xlsx".equals(ext) && !".pptx".equals(ext)) {
            throw new IllegalArgumentException("仅支持 DOCX、XLSX 和 PPTX 文件");
        }
        byte[] binary = fileService.readProjectBinary(projectRoot, relativePath, WorkspaceFileService.MAX_BINARY_PREVIEW_SIZE);
        Map<String, String> entries = unzipUtf8(binary);
        return switch (ext) {
            case ".docx" -> parseWord(entries, relativePath);
            case ".xlsx" -> parseExcel(entries, relativePath);
            default -> parsePowerPoint(entries, relativePath);
        };
    }

    private FileGitModels.WordDocumentPreview parseWord(Map<String, String> entries, String relativePath) {
        String xml = entries.getOrDefault("word/document.xml", "");
        if (xml.isEmpty()) {
            throw new IllegalArgumentException("Word 文档缺少正文内容");
        }
        List<String> paragraphs = new ArrayList<>();
        Matcher matcher = PARAGRAPH_PATTERN.matcher(xml);
        while (matcher.find()) {
            String text = String.join("", extractTagText(matcher.group(1), "w:t")).trim();
            if (!text.isEmpty()) {
                paragraphs.add(text);
            }
        }
        return new FileGitModels.WordDocumentPreview("word", relativePath, paragraphs);
    }

    private FileGitModels.SpreadsheetDocumentPreview parseExcel(Map<String, String> entries, String relativePath) {
        List<String> sharedStrings = new ArrayList<>();
        Matcher siMatcher = SI_PATTERN.matcher(entries.getOrDefault("xl/sharedStrings.xml", ""));
        while (siMatcher.find()) {
            sharedStrings.add(String.join("", extractTagText(siMatcher.group(1), "t")));
        }

        Map<String, String> relTargets = new LinkedHashMap<>();
        Matcher relMatcher = REL_PATTERN.matcher(entries.getOrDefault("xl/_rels/workbook.xml.rels", ""));
        while (relMatcher.find()) {
            String target = relMatcher.group(2);
            relTargets.put(relMatcher.group(1), target.startsWith("/") ? target.substring(1) : target);
        }

        List<String[]> sheetRefs = new ArrayList<>();
        Matcher sheetMatcher = SHEET_PATTERN.matcher(entries.getOrDefault("xl/workbook.xml", ""));
        while (sheetMatcher.find()) {
            sheetRefs.add(new String[]{decodeXml(sheetMatcher.group(1)), sheetMatcher.group(2)});
        }
        if (sheetRefs.isEmpty()) {
            sheetRefs.add(new String[]{"工作表 1", "rId1"});
        }

        List<FileGitModels.SpreadsheetSheet> sheets = new ArrayList<>();
        for (int i = 0; i < sheetRefs.size(); i++) {
            String sheetName = sheetRefs.get(i)[0];
            String relId = sheetRefs.get(i)[1];
            String target = relTargets.getOrDefault(relId, "xl/worksheets/sheet" + (i + 1) + ".xml");
            String xmlKey = target.startsWith("xl/") ? target : "xl/" + target;
            String sheetXml = entries.getOrDefault(xmlKey, "");
            List<List<String>> rows = new ArrayList<>();
            Matcher rowMatcher = ROW_PATTERN.matcher(sheetXml);
            while (rowMatcher.find()) {
                List<String> cells = new ArrayList<>();
                Matcher cellMatcher = CELL_PATTERN.matcher(rowMatcher.group(1));
                while (cellMatcher.find()) {
                    String attrs = cellMatcher.group(1);
                    String fullCell = cellMatcher.group(0);
                    String val = parseCellValue(fullCell, sharedStrings);
                    Matcher refMatcher = CELL_REF_PATTERN.matcher(attrs);
                    int colIdx = refMatcher.find() ? columnIndex(refMatcher.group(1)) : cells.size();
                    while (cells.size() <= colIdx) {
                        cells.add("");
                    }
                    cells.set(colIdx, val);
                }
                rows.add(cells);
            }
            sheets.add(new FileGitModels.SpreadsheetSheet(sheetName, rows));
        }
        return new FileGitModels.SpreadsheetDocumentPreview("excel", relativePath, sheets);
    }

    private FileGitModels.PresentationDocumentPreview parsePowerPoint(Map<String, String> entries, String relativePath) {
        List<Map.Entry<Integer, String>> slides = new ArrayList<>();
        for (String key : entries.keySet()) {
            Matcher m = SLIDE_NAME_PATTERN.matcher(key);
            if (m.matches()) {
                slides.add(Map.entry(Integer.parseInt(m.group(1)), key));
            }
        }
        slides.sort(Comparator.comparingInt(Map.Entry::getKey));
        List<FileGitModels.PresentationSlide> out = new ArrayList<>();
        for (int i = 0; i < slides.size(); i++) {
            out.add(new FileGitModels.PresentationSlide(i + 1, extractTagText(entries.get(slides.get(i).getValue()), "a:t")));
        }
        return new FileGitModels.PresentationDocumentPreview("powerpoint", relativePath, out);
    }

    private static Map<String, String> unzipUtf8(byte[] data) {
        Map<String, String> entries = new LinkedHashMap<>();
        try (ZipInputStream zis = new ZipInputStream(new ByteArrayInputStream(data))) {
            ZipEntry entry;
            while ((entry = zis.getNextEntry()) != null) {
                if (!entry.isDirectory() && (entry.getName().endsWith(".xml") || entry.getName().endsWith(".rels"))) {
                    entries.put(entry.getName(), new String(zis.readAllBytes(), StandardCharsets.UTF_8));
                }
            }
            return entries;
        } catch (IOException ex) {
            throw new IllegalArgumentException("Office 文件无法读取或已损坏");
        }
    }

    private static List<String> extractTagText(String xml, String tag) {
        List<String> values = new ArrayList<>();
        Pattern p = Pattern.compile("<" + Pattern.quote(tag) + "(?:\\s[^>]*)?>([\\s\\S]*?)</" + Pattern.quote(tag) + ">");
        Matcher m = p.matcher(xml);
        while (m.find()) {
            String value = decodeXml(m.group(1)).replaceAll("<[^>]+>", "").trim();
            if (!value.isEmpty()) {
                values.add(value);
            }
        }
        return values;
    }

    private static String parseCellValue(String cellXml, List<String> sharedStrings) {
        Matcher typeMatcher = CELL_TYPE_PATTERN.matcher(cellXml);
        String type = typeMatcher.find() ? typeMatcher.group(1) : null;
        if ("inlineStr".equals(type)) {
            return String.join("", extractTagText(cellXml, "t"));
        }
        List<String> vs = extractTagText(cellXml, "v");
        String raw = vs.isEmpty() ? "" : vs.get(0);
        if ("s".equals(type)) {
            try {
                int idx = Integer.parseInt(raw);
                if (idx >= 0 && idx < sharedStrings.size()) {
                    return sharedStrings.get(idx);
                }
            } catch (NumberFormatException ignored) {
                // fallback raw
            }
        }
        return decodeXml(raw);
    }

    private static int columnIndex(String ref) {
        int result = 0;
        for (int i = 0; i < ref.length(); i++) {
            char c = Character.toUpperCase(ref.charAt(i));
            if (c < 'A' || c > 'Z') {
                break;
            }
            result = result * 26 + (c - 'A' + 1);
        }
        return Math.max(0, result - 1);
    }

    private static String decodeXml(String value) {
        return value
                .replaceAll("<!\\[CDATA\\[([\\s\\S]*?)]]>", "$1")
                .replace("&amp;", "&")
                .replace("&lt;", "<")
                .replace("&gt;", ">")
                .replace("&quot;", "\"")
                .replace("&apos;", "'");
    }
}
