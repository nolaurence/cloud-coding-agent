package cn.nolaurence.proxy.agent.persistence.base;

import io.mybatis.mapper.Mapper;
import io.mybatis.provider.Caching;
import org.apache.ibatis.annotations.InsertProvider;
import org.apache.ibatis.annotations.Lang;

import java.io.Serializable;

/**
 * 项目通用 Mapper 基类（置于 persistence.base 包下，避免被 @MapperScan 扫描为具体 Mapper Bean）。
 */
public interface AppBaseMapper<T, I extends Serializable> extends Mapper<T, I> {

    @Lang(Caching.class)
    @InsertProvider(type = UpsertProvider.class, method = "upsert")
    int upsert(T entity);
}
