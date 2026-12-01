import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  Post,
  Put,
  Query,
} from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { ShelterDonationDto } from '@application/dto/user/shelter-application.dto';
import {
  IsBoolean,
  IsEmail,
  ArrayMaxSize,
  IsArray,
  IsIn,
  IsOptional,
  IsString,
  IsUrl,
  Length,
} from 'class-validator';
import { AdminService } from '@services/admin/admin.service';
import { ListingImportService } from '@services/import/listing-import.service';
import { Pagination, PaginationParams } from '@shared/pagination.helper';
import { Cookies } from '@shared/cookie.helper';

class ResolveReportDto {
  @IsIn(['dismiss', 'hide_listing', 'ban_user'])
  action: 'dismiss' | 'hide_listing' | 'ban_user';
}

class DeleteUserDto {
  // Must equal the target's email — typed by the admin as a confirmation.
  @IsEmail()
  confirm_email: string;
}

class AdminMessageDto {
  @IsString()
  @Length(1, 2000)
  body: string;
}

const AUDIENCES = ['all', 'shelters', 'posters'] as const;

class BroadcastDto extends AdminMessageDto {
  @IsIn(AUDIENCES)
  audience: (typeof AUDIENCES)[number];
}

class ReviewShelterDto {
  @IsBoolean()
  approve: boolean;
}

class ReviewListingDto extends ReviewShelterDto {
  // Shown to the owner when rejecting.
  @IsOptional()
  @IsString()
  @Length(0, 500)
  reason?: string;
}

// Shelter profile opened by the team; the shelter sets its own password via
// the invite link.
class CreateShelterDto extends ShelterDonationDto {
  @IsEmail()
  email: string;

  @IsString()
  @Length(2, 100)
  shelter_name: string;

  @IsString()
  @Length(2, 80)
  shelter_city: string;

  @IsOptional()
  @IsString()
  @Length(0, 2000)
  shelter_description?: string;

  @IsOptional()
  @IsUrl({ require_protocol: true, protocols: ['http', 'https'] })
  shelter_website?: string;

  @IsOptional()
  @IsString()
  @Length(6, 30)
  shelter_phone?: string;

  @IsOptional()
  @IsIn(['hr', 'en'])
  language?: 'hr' | 'en';

  // false = only return the link (the admin sends it personally).
  @IsOptional()
  @IsBoolean()
  send_email?: boolean;
}

class ShelterInviteDto {
  @IsOptional()
  @IsBoolean()
  send_email?: boolean;
}

class ImportListingDto {
  // Pasted Facebook/Instagram post or website text about one animal.
  @IsString()
  @Length(10, 8000)
  text: string;

  // Photos already uploaded via POST /upload (sent to Claude with the text).
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(8)
  @IsString({ each: true })
  image_urls?: string[];
}

// Every route is admin-only — enforced in AdminService via requireAdmin.
@Controller('/admin')
export class AdminController {
  constructor(
    private readonly adminService: AdminService,
    private readonly listingImportService: ListingImportService,
  ) {}

  // Claude reads a shelter's post and returns listing fields to review.
  @Post('/import/listing')
  @Throttle({ default: { limit: 60, ttl: 60 * 60_000 } })
  importListing(
    @Body() body: ImportListingDto,
    @Cookies('token') token: string,
  ) {
    return this.listingImportService.parse(token, body.text, body.image_urls);
  }

  @Get('/stats')
  stats(@Cookies('token') token: string) {
    return this.adminService.stats(token);
  }

  @Get('/reports')
  reports(
    @Cookies('token') token: string,
    @Query('status') status = 'open',
    @PaginationParams() pagination: Pagination,
  ) {
    return this.adminService.reports(token, status, pagination);
  }

  @Post('/reports/:id/resolve')
  resolve(
    @Param('id') id: string,
    @Body() body: ResolveReportDto,
    @Cookies('token') token: string,
  ) {
    return this.adminService.resolveReport(token, id, body.action);
  }

  @Post('/listings/:id/hide')
  hide(@Param('id') id: string, @Cookies('token') token: string) {
    return this.adminService.setListingHidden(token, id, true);
  }

  @Post('/listings/:id/unhide')
  unhide(@Param('id') id: string, @Cookies('token') token: string) {
    return this.adminService.setListingHidden(token, id, false);
  }

  @Get('/users')
  users(
    @Cookies('token') token: string,
    @Query() query: { search?: string; filter?: string },
    @PaginationParams() pagination: Pagination,
  ) {
    return this.adminService.users(token, query, pagination);
  }

  @Get('/users/:id')
  userDetail(@Param('id') id: string, @Cookies('token') token: string) {
    return this.adminService.userDetail(token, id);
  }

  @Post('/users/:id/ban')
  ban(@Param('id') id: string, @Cookies('token') token: string) {
    return this.adminService.setUserBanned(token, id, true);
  }

  @Post('/users/:id/unban')
  unban(@Param('id') id: string, @Cookies('token') token: string) {
    return this.adminService.setUserBanned(token, id, false);
  }

  @Delete('/users/:id')
  @Throttle({ default: { limit: 20, ttl: 60 * 60_000 } })
  deleteUser(
    @Param('id') id: string,
    @Body() body: DeleteUserDto,
    @Cookies('token') token: string,
  ) {
    return this.adminService.deleteUser(token, id, body.confirm_email);
  }

  @Post('/users/:id/message')
  @Throttle({ default: { limit: 60, ttl: 60 * 60_000 } })
  messageUser(
    @Param('id') id: string,
    @Body() body: AdminMessageDto,
    @Cookies('token') token: string,
  ) {
    return this.adminService.messageUser(token, id, body.body);
  }

  @Get('/broadcast/count')
  broadcastCount(
    @Query('audience') audience: string,
    @Cookies('token') token: string,
  ) {
    return this.adminService.broadcastCount(token, audience ?? 'all');
  }

  @Post('/broadcast')
  @Throttle({ default: { limit: 5, ttl: 60 * 60_000 } })
  broadcast(@Body() body: BroadcastDto, @Cookies('token') token: string) {
    return this.adminService.broadcast(token, body.audience, body.body);
  }

  @Get('/listings')
  listings(
    @Cookies('token') token: string,
    @Query() query: { search?: string; status?: string; type?: string },
    @PaginationParams() pagination: Pagination,
  ) {
    return this.adminService.listings(token, query, pagination);
  }

  @Get('/listings/:id')
  listingDetail(@Param('id') id: string, @Cookies('token') token: string) {
    return this.adminService.listingDetail(token, id);
  }

  @Post('/listings/:id/review')
  reviewListing(
    @Param('id') id: string,
    @Body() body: ReviewListingDto,
    @Cookies('token') token: string,
  ) {
    return this.adminService.reviewListing(
      token,
      id,
      body.approve,
      body.reason,
    );
  }

  @Delete('/listings/:id')
  @Throttle({ default: { limit: 60, ttl: 60 * 60_000 } })
  deleteListing(@Param('id') id: string, @Cookies('token') token: string) {
    return this.adminService.deleteListing(token, id);
  }

  @Get('/activity')
  activity(
    @Cookies('token') token: string,
    @PaginationParams() pagination: Pagination,
  ) {
    return this.adminService.activity(token, pagination);
  }

  @Get('/shelters/pending')
  pendingShelters(@Cookies('token') token: string) {
    return this.adminService.pendingShelters(token);
  }

  @Post('/shelters')
  createShelter(
    @Body() body: CreateShelterDto,
    @Cookies('token') token: string,
  ) {
    return this.adminService.createShelter(token, body);
  }

  @Put('/shelters/:id/donations')
  setShelterDonations(
    @Param('id') id: string,
    @Body() body: ShelterDonationDto,
    @Cookies('token') token: string,
  ) {
    return this.adminService.setShelterDonations(token, id, body);
  }

  @Post('/shelters/:id/invite')
  shelterInvite(
    @Param('id') id: string,
    @Body() body: ShelterInviteDto,
    @Cookies('token') token: string,
  ) {
    return this.adminService.shelterInvite(token, id, body.send_email ?? true);
  }

  @Post('/shelters/:id/review')
  reviewShelter(
    @Param('id') id: string,
    @Body() body: ReviewShelterDto,
    @Cookies('token') token: string,
  ) {
    return this.adminService.reviewShelter(token, id, body.approve);
  }
}
