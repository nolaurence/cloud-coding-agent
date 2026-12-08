package cn.nolaurence.proxy.agent.persistence.base;

import io.mybatis.provider.EntityColumn;
import io.mybatis.provider.SqlScript;
import org.apache.ibatis.builder.annotation.ProviderContext;

import java.util.List;
import java.util.stream.Collectors;

/**
 * 基于 io.mybatis:mybatis-mapper 元数据的通用 MySQL / H2(MODE=MySQL) Upsert SQL 提供器。
 * 自动读取 @Entity.Table / @Entity.Column（含 id、updatable、jdbcType、typeHandler）并缓存编译后的 SQL。
 */
public final class UpsertProvider {

    private UpsertProvider() {
    }

    public static String upsert(ProviderContext providerContext) {
        return SqlScript.caching(providerContext, entity -> {
            List<EntityColumn> insertCols = entity.insertColumns();
            String columns = insertCols.stream()
                    .map(EntityColumn::column)
                    .collect(Collectors.joining(", "));
            String values = insertCols.stream()
                    .map(EntityColumn::variables)
                    .collect(Collectors.joining(", "));
            String updates = entity.updateColumns().stream()
                    .filter(col -> !col.id())
                    .map(col -> col.column() + " = VALUES(" + col.column() + ")")
                    .collect(Collectors.joining(", "));
            if (updates.isEmpty()) {
                return "INSERT IGNORE INTO " + entity.tableName()
                        + " (" + columns + ") VALUES (" + values + ")";
            }
            return "INSERT INTO " + entity.tableName()
                    + " (" + columns + ") VALUES (" + values + ")"
                    + " ON DUPLICATE KEY UPDATE " + updates;
        });
    }
}
