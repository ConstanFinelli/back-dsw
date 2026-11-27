import { Check, Collection, Entity, OneToMany, PrimaryKey, Property } from "@mikro-orm/core"
import type { UserCoupon } from "../user_coupon/user_coupon.entities.js";

@Entity()
@Check({ name: 'coupon_discount_range_check', expression: 'discount >= 0 and discount <= 100' })
export class Coupon{
    @PrimaryKey()
    id?:number

    @Property({ type: 'decimal', precision: 5, scale: 2, runtimeType: 'number' })
    discount!: number;

    @Property({fieldName: 'expiringDate'})
    expiringDate!:Date

    @Property()
    status!:string

    @Property({ default: false })
    isWelcome: boolean = false;

    @Property({ default: false })
    isTemplate: boolean = false;

    // Relación con usuarios a través de tabla intermedia
    @OneToMany(() => 'UserCoupon', (userCoupon: UserCoupon) => userCoupon.coupon)
    userCoupons = new Collection<UserCoupon>(this);
} 